import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type {
  CollaborationInputObservation,
  CollaborationReviewObservation,
  DelegateRoleInput,
  RunUsageMetrics,
} from '@pact/contracts'

import { sanitizeNativeTerminalFailure } from '@pact/agent-runtime'
import {
  enterWorktreeToolInputShape,
  exitWorktreeToolInputShape,
  isTaskTool,
  taskInputSchemas,
} from '@pact/contracts'

import type { AgyIngress } from '../agy-acp-connection'

import { AgentExecutionError, classifyAgentError } from '../agent-execution-error'
import { isValidAgyTrajectoryId } from '../agy-native-storage'
import { isAgyBrainArtifactPath, workspaceRelativePath } from '../native-file-changes'
import { safeNativePermissionText } from '../native-permission-wait'
import { extractAgyUsageUpdate } from '../usage-metrics-normalizer'
import {
  AGY_MCP_MAX_FINGERPRINT_BYTES,
  AGY_MCP_MAX_FINGERPRINT_KEYS,
  AGY_MCP_MAX_PROGRESS_TOKEN_BYTES,
  AGY_MCP_MAX_TOOL_CALL_ID_BYTES,
  AGY_PROGRESS_TOKEN_PATTERN,
  AGY_STRICT_STEP_INDEX_PATTERN,
  VALID_ACP_STOP_REASONS,
  asString,
  isPlainObject,
  normalizeAcpToolStatus,
  type ActiveAgyRun,
  type CanonicalProgressToken,
  type CompactArgsFingerprint,
  type StructuredProgressToken,
  type ValidatedAgyFrame,
} from './types'

export function hasValidArtifactMetadata(args: Record<string, unknown> | undefined): boolean {
  if (!args) return false
  const meta = args.ArtifactMetadata ?? args.artifactMetadata
  if (!isPlainObject(meta)) return false
  return Object.keys(meta).length > 0
}

const SAFE_BRAIN_COMPONENT_PATTERN = /^[A-Za-z0-9._-]+$/u

function isEnoentFsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export function verifyNonSymlinkBrainEntry(
  targetPath: string,
  expectedKind: 'dir' | 'file',
): 'exists' | 'missing' | 'invalid' {
  try {
    const st = lstatSync(targetPath)
    if (st.isSymbolicLink()) return 'invalid'
    if (expectedKind === 'dir' ? !st.isDirectory() : !st.isFile()) return 'invalid'
    if (expectedKind === 'file' && st.nlink !== 1) return 'invalid'
    if (realpathSync(targetPath) !== targetPath) return 'invalid'
    return 'exists'
  } catch (error) {
    return isEnoentFsError(error) ? 'missing' : 'invalid'
  }
}

function resolveBrainPlanThreeSegmentFileName(
  baseRoot: string,
  candidatePath: string,
  nativeSessionId: string,
): string | undefined {
  const rel = relative(baseRoot, candidatePath).replaceAll('\\', '/')
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  const parts = rel.split('/')
  if (parts.length !== 3 || parts[0] !== 'brain' || parts[1] !== nativeSessionId) return undefined
  const fileName = parts[2]!
  if (
    !fileName ||
    !fileName.toLowerCase().endsWith('.md') ||
    fileName === '.md' ||
    fileName.startsWith('..') ||
    !SAFE_BRAIN_COMPONENT_PATTERN.test(fileName)
  ) {
    return undefined
  }
  return fileName
}

export function isVerifiedDirectBrainPlanWriteTarget(
  rawPath: string,
  cwd: string,
  appDataDirs: readonly string[],
  nativeSessionId: string,
): boolean {
  if (
    !nativeSessionId ||
    nativeSessionId === '.' ||
    nativeSessionId === '..' ||
    !SAFE_BRAIN_COMPONENT_PATTERN.test(nativeSessionId) ||
    !rawPath ||
    rawPath.length > 4096 ||
    !rawPath.toLowerCase().endsWith('.md')
  ) {
    return false
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  if (rawPath.split(/[/\\]/u).some((segment) => segment === '..')) {
    return false
  }
  const candidatePath = isAbsolute(rawPath) ? resolvePath(rawPath) : resolvePath(cwd, rawPath)
  if (workspaceRelativePath(candidatePath, cwd) !== undefined) {
    return false
  }
  for (const dir of appDataDirs) {
    let dirStat: ReturnType<typeof lstatSync>
    let canonicalAppData: string
    try {
      dirStat = lstatSync(dir)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue
      canonicalAppData = realpathSync(dir)
    } catch {
      continue
    }
    const resolvedDir = resolvePath(dir)
    let fileName = resolveBrainPlanThreeSegmentFileName(
      canonicalAppData,
      candidatePath,
      nativeSessionId,
    )
    if (!fileName) {
      let resolvedDirMatches = false
      try {
        resolvedDirMatches = realpathSync(resolvedDir) === canonicalAppData
      } catch {
        resolvedDirMatches = false
      }
      if (resolvedDirMatches) {
        fileName = resolveBrainPlanThreeSegmentFileName(resolvedDir, candidatePath, nativeSessionId)
      }
    }
    if (!fileName) {
      const candidateAppData = dirname(dirname(dirname(candidatePath)))
      try {
        const candStat = lstatSync(candidateAppData)
        if (
          candStat.isDirectory() &&
          !candStat.isSymbolicLink() &&
          realpathSync(candidateAppData) === canonicalAppData
        ) {
          fileName = resolveBrainPlanThreeSegmentFileName(
            candidateAppData,
            candidatePath,
            nativeSessionId,
          )
        }
      } catch {
        fileName = undefined
      }
    }
    if (!fileName) continue

    const brainDir = join(canonicalAppData, 'brain')
    const sessionDir = join(brainDir, nativeSessionId)
    const leafPath = join(sessionDir, fileName)

    const brainState = verifyNonSymlinkBrainEntry(brainDir, 'dir')
    if (brainState === 'invalid') continue
    if (brainState === 'missing') {
      if (
        verifyNonSymlinkBrainEntry(sessionDir, 'dir') === 'missing' &&
        verifyNonSymlinkBrainEntry(leafPath, 'file') === 'missing'
      ) {
        return true
      }
      continue
    }

    const sessionState = verifyNonSymlinkBrainEntry(sessionDir, 'dir')
    if (sessionState === 'invalid') continue
    if (sessionState === 'missing') {
      if (verifyNonSymlinkBrainEntry(leafPath, 'file') === 'missing') {
        return true
      }
      continue
    }

    const leafState = verifyNonSymlinkBrainEntry(leafPath, 'file')
    if (leafState === 'exists' || leafState === 'missing') {
      return true
    }
  }
  return false
}

export function isMarkdownBrainPlanArtifact(
  rawPath: string,
  cwd: string,
  appDataDirs: readonly string[],
  nativeSessionId: string,
): boolean {
  if (!rawPath.toLowerCase().endsWith('.md')) return false
  return appDataDirs.some((dir) => isAgyBrainArtifactPath(rawPath, cwd, dir, nativeSessionId))
}

export function hashCallIdDigest(toolCallId: string): string {
  return createHash('sha256').update(toolCallId, 'utf8').digest('hex')
}

export function canonicalizeProgressToken(raw: unknown): CanonicalProgressToken | undefined {
  const rawStr =
    typeof raw === 'string'
      ? raw
      : typeof raw === 'number' && Number.isSafeInteger(raw)
        ? String(raw)
        : undefined
  if (
    !rawStr ||
    rawStr.length === 0 ||
    Buffer.byteLength(rawStr, 'utf8') > AGY_MCP_MAX_PROGRESS_TOKEN_BYTES
  ) {
    return undefined
  }
  const match = AGY_PROGRESS_TOKEN_PATTERN.exec(rawStr)
  if (!match) {
    return { canonical: rawStr }
  }
  const trajectoryId = match[1]!
  const digits = match[2]!
  const stepIdx = Number(digits)
  if (!isValidAgyTrajectoryId(trajectoryId) || !Number.isSafeInteger(stepIdx) || stepIdx < 0) {
    return undefined
  }
  const hasLeadingZeros = !AGY_STRICT_STEP_INDEX_PATTERN.test(digits)
  return {
    canonical: `${trajectoryId}:${stepIdx}`,
    structured: {
      trajectoryId,
      stepIdx,
      hasLeadingZeros,
    },
  }
}

export function parseRootProgressToken(raw: unknown): StructuredProgressToken | undefined {
  const parsed = canonicalizeProgressToken(raw)
  if (
    !parsed ||
    !parsed.structured ||
    parsed.structured.hasLeadingZeros ||
    !isValidAgyTrajectoryId(parsed.structured.trajectoryId)
  ) {
    return undefined
  }
  return {
    canonical: parsed.canonical,
    structured: {
      trajectoryId: parsed.structured.trajectoryId,
      stepIdx: parsed.structured.stepIdx,
      hasLeadingZeros: false,
    },
  }
}

const PACT_SEMANTIC_ARG_KEYS = new Set([
  ...Object.keys(enterWorktreeToolInputShape),
  ...Object.keys(exitWorktreeToolInputShape),
  'mode',
  'scope',
  'steps',
  'cursor',
  'taskId',
  'section',
  'resultRevision',
  'executionVersion',
  'verdict',
  'questions',
  'findings',
  'outcome',
  'title',
  'target',
  'kind',
  'reason',
  'text',
  'offset',
  'complete',
  'source',
  'part',
  'document',
  'batchId',
  'cutoffId',
  'originMessageId',
  'imageId',
  'revision',
  'messageId',
  'commentId',
  'query',
  'sourceReference',
  'ordinal',
  'context',
  'runId',
  'grant',
  'roleSlug',
  'goal',
  'doneCriteria',
  'brief',
  'deliveryMode',
  'resumeDelegationId',
  'contextRefs',
  'suggestedPaths',
  'sessionId',
  'projectId',
  'includeArchived',
  'search',
  'limit',
  'includePlan',
  'agentId',
  'level',
  'operation',
  'since',
  'includeRunFailures',
  'initialPrompt',
  'useWorktree',
  'branchName',
  'baseRef',
  'groupId',
  'targetSessionId',
  'message',
  'delivery',
  'replyToCaller',
  'pinned',
  'actionKind',
  'targetLabel',
  'draftInstruction',
  'targetProjectId',
  'crossProject',
  'terminalId',
  'maxBytes',
])

const AGY_CANONICAL_HASH_MAX_DEPTH = 12
const AGY_CANONICAL_HASH_MAX_NODES = 16_384

function updateCanonicalJsonHash(
  hasher: ReturnType<typeof createHash>,
  value: unknown,
  depth = 0,
  budget: { remaining: number } = { remaining: AGY_CANONICAL_HASH_MAX_NODES },
): boolean {
  if (depth > AGY_CANONICAL_HASH_MAX_DEPTH || budget.remaining <= 0) {
    return false
  }
  budget.remaining -= 1
  if (value === null || typeof value !== 'object') {
    hasher.update(JSON.stringify(value) ?? 'null')
    return true
  }
  if (Array.isArray(value)) {
    hasher.update('[')
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hasher.update(',')
      if (!updateCanonicalJsonHash(hasher, value[i], depth + 1, budget)) {
        return false
      }
    }
    hasher.update(']')
    return true
  }
  const entries: Array<[string, unknown]> = []
  let seenKeys = 0
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    seenKeys += 1
    if (seenKeys > budget.remaining) {
      budget.remaining = -1
      return false
    }
    const entryVal: unknown = Reflect.get(value, key)
    if (entryVal !== undefined) {
      entries.push([key, entryVal])
    }
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  hasher.update('{')
  for (let i = 0; i < entries.length; i += 1) {
    const [key, entryVal] = entries[i]!
    if (i > 0) hasher.update(',')
    hasher.update(JSON.stringify(key))
    hasher.update(':')
    if (!updateCanonicalJsonHash(hasher, entryVal, depth + 1, budget)) {
      return false
    }
  }
  hasher.update('}')
  return true
}

const defaultDeliveryDigest = createHash('sha256')
  .update(JSON.stringify('with_batch'))
  .digest('hex')
function computeFullDigestFromKeyDigests(keyDigests: ReadonlyMap<string, string>): string {
  // Leave partial frame keys intact for conflict checks during merging. Only the
  // complete call identity treats the default as equivalent to omission.
  const defaultMode =
    keyDigests.get('deliveryMode') === defaultDeliveryDigest &&
    ['roleSlug', 'goal', 'doneCriteria'].every((key) => keyDigests.has(key))
  const sorted = [...keyDigests.entries()]
    .filter(([key]) => !defaultMode || key !== 'deliveryMode')
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const hasher = createHash('sha256')
  hasher.update('{')
  for (let i = 0; i < sorted.length; i += 1) {
    const [key, digest] = sorted[i]!
    if (i > 0) hasher.update(',')
    hasher.update(JSON.stringify(key))
    hasher.update(':')
    hasher.update(digest)
  }
  hasher.update('}')
  return hasher.digest('hex')
}

export function buildCompactArgsFingerprint(
  rawRecord: Record<string, unknown>,
  stripToolSummary: boolean,
): CompactArgsFingerprint | undefined {
  const filtered: Array<[string, unknown]> = []
  let inspectedKeys = 0
  for (const key in rawRecord) {
    if (!Object.hasOwn(rawRecord, key)) continue
    inspectedKeys += 1
    if (inspectedKeys > AGY_CANONICAL_HASH_MAX_NODES) return undefined
    const val = rawRecord[key]
    if (val === undefined) continue
    if (stripToolSummary && key === 'toolSummary') continue
    if (key.length > 128) return undefined
    filtered.push([key, val])
    if (filtered.length > AGY_MCP_MAX_FINGERPRINT_KEYS) return undefined
  }
  const keyDigests = new Map<string, string>()
  let approxBytes = 128
  const budget = { remaining: AGY_CANONICAL_HASH_MAX_NODES }
  for (const [key, val] of filtered) {
    const hasher = createHash('sha256')
    if (!updateCanonicalJsonHash(hasher, val, 0, budget)) {
      return undefined
    }
    const digest = hasher.digest('hex')
    keyDigests.set(key, digest)
    approxBytes += Buffer.byteLength(key, 'utf8') + digest.length + 32
    if (approxBytes > AGY_MCP_MAX_FINGERPRINT_BYTES) return undefined
  }
  const fullDigest = computeFullDigestFromKeyDigests(keyDigests)
  return { fullDigest, keyDigests, approxBytes }
}

export function mergeArgsFingerprints(
  existing: CompactArgsFingerprint | undefined,
  incoming: CompactArgsFingerprint | undefined,
):
  | { readonly kind: 'ok'; readonly fingerprint: CompactArgsFingerprint | undefined }
  | { readonly kind: 'conflict' } {
  if (incoming === undefined) return { kind: 'ok', fingerprint: existing }
  if (existing === undefined) return { kind: 'ok', fingerprint: incoming }
  if (fingerprintsConflict(existing, incoming)) return { kind: 'conflict' }
  if (incoming.keyDigests.size === 0) {
    // Summary-only update retains all previously observed semantic keys!
    return { kind: 'ok', fingerprint: existing }
  }
  if (existing.keyDigests.size === 0) {
    return { kind: 'ok', fingerprint: incoming }
  }
  const merged = new Map<string, string>(existing.keyDigests)
  let approxBytes = existing.approxBytes
  for (const [key, digest] of incoming.keyDigests) {
    if (!merged.has(key)) {
      merged.set(key, digest)
      if (merged.size > AGY_MCP_MAX_FINGERPRINT_KEYS) return { kind: 'conflict' }
      approxBytes += Buffer.byteLength(key, 'utf8') + digest.length + 32
      if (approxBytes > AGY_MCP_MAX_FINGERPRINT_BYTES) return { kind: 'conflict' }
    }
  }
  return {
    kind: 'ok',
    fingerprint: {
      fullDigest: computeFullDigestFromKeyDigests(merged),
      keyDigests: merged,
      approxBytes,
    },
  }
}

export function mergePlainArgsRecords(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): { readonly kind: 'ok'; readonly args: Record<string, unknown> } | { readonly kind: 'conflict' } {
  if (!existing) return { kind: 'ok', args: { ...incoming } }
  const merged: Record<string, unknown> = { ...existing }
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    if (key === 'toolSummary') {
      merged[key] = value
      continue
    }
    if (Object.hasOwn(existing, key) && existing[key] !== undefined) {
      if (!isDeepStrictEqual(existing[key], value)) {
        return { kind: 'conflict' }
      }
    } else {
      merged[key] = value
    }
  }
  return { kind: 'ok', args: merged }
}

export function compareArgsFingerprints(
  acp: CompactArgsFingerprint | undefined,
  http: CompactArgsFingerprint,
): 'exact' | 'subset' | 'missing_acp_args' | 'mismatch' {
  if (acp === undefined) return 'missing_acp_args'
  if (acp.fullDigest === http.fullDigest) return 'exact'
  for (const [key, httpDigest] of http.keyDigests) {
    if (acp.keyDigests.get(key) !== httpDigest) {
      return 'mismatch'
    }
  }
  for (const key of acp.keyDigests.keys()) {
    if (!http.keyDigests.has(key) && PACT_SEMANTIC_ARG_KEYS.has(key)) {
      return 'mismatch'
    }
  }
  return 'subset'
}

function fingerprintsConflict(a: CompactArgsFingerprint, b: CompactArgsFingerprint): boolean {
  for (const [key, hashA] of a.keyDigests) {
    const hashB = b.keyDigests.get(key)
    if (hashB !== undefined && hashB !== hashA) {
      return true
    }
  }
  return false
}

export const PACT_OWNED_MCP_SERVER_RE =
  /^(?:pact_lead|pact_specialist_review|pact_specialist_direct|pact_specialist_source|pact_peer)(?:_[a-f0-9]{8,32})?$/u

export function resolveValidatedAgyToolIdentity(params: {
  readonly validated: ValidatedAgyFrame
  readonly inheritedName: string | undefined
  readonly existingName: string | undefined
  readonly isSameVerifiedToolIdentity: (a: string, b: string) => boolean
}): {
  readonly identityConflict: boolean
  readonly wrapperInvalid: boolean
  readonly boundToolName: string | undefined
  readonly argsEvidence: ValidatedAgyFrame['argsEvidence']
  readonly frameArgs: Record<string, unknown> | undefined
  readonly frameRawInput: Record<string, unknown> | undefined
} {
  const { validated, inheritedName, existingName, isSameVerifiedToolIdentity } = params
  let identityConflict = false
  let wrapperInvalid = false
  let boundToolName: string | undefined
  let argsEvidence = validated.argsEvidence
  let frameArgs = validated.frameArgs
  let frameRawInput = validated.frameRawInput

  if (validated.explicitToolName !== undefined) {
    if (
      existingName !== undefined &&
      !isSameVerifiedToolIdentity(existingName, validated.explicitToolName)
    ) {
      identityConflict = true
    }
  } else if (!validated.explicitToolNameInvalid && validated.mcpWrapper !== undefined) {
    if (validated.mcpWrapper.kind === 'invalid') {
      wrapperInvalid = true
    } else {
      const wrapperName = validated.mcpWrapper.canonicalToolName
      const knownName = inheritedName ?? existingName
      if (
        (inheritedName !== undefined && !isSameVerifiedToolIdentity(inheritedName, wrapperName)) ||
        (existingName !== undefined && !isSameVerifiedToolIdentity(existingName, wrapperName))
      ) {
        identityConflict = true
      } else if (
        knownName === undefined &&
        PACT_OWNED_MCP_SERVER_RE.test(validated.mcpWrapper.serverName)
      ) {
        wrapperInvalid = true
      } else {
        if (knownName === undefined) {
          boundToolName = wrapperName
        }
        argsEvidence = validated.mcpWrapper.argsEvidence
        frameArgs = validated.rawArgsPresent ? validated.mcpWrapper.unwrappedArgs : undefined
        frameRawInput = validated.rawInputPresent ? validated.mcpWrapper.unwrappedArgs : undefined
      }
    }
  }
  return { identityConflict, wrapperInvalid, boundToolName, argsEvidence, frameArgs, frameRawInput }
}

const AGY_MCP_WRAPPER_SERVER_RE = /^[A-Za-z0-9._-]{1,64}$/u
const AGY_MCP_WRAPPER_TOOL_RE = /^[A-Za-z0-9._-]{1,80}$/u
const AGY_MCP_WRAPPER_ALLOWED_KEYS = new Set(['ServerName', 'ToolName', 'Arguments', 'toolSummary'])

function unwrapAgyMcpToolCallEnvelope(envelope: Record<string, unknown>):
  | { readonly kind: 'passthrough' }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'unwrapped'
      readonly serverName: string
      readonly toolName: string
      readonly canonicalToolName: string
      readonly argsEvidence: ValidatedAgyFrame['argsEvidence']
      readonly unwrappedArgs: Record<string, unknown> | undefined
    } {
  const serverName = Object.hasOwn(envelope, 'ServerName') ? envelope.ServerName : undefined
  const toolName = Object.hasOwn(envelope, 'ToolName') ? envelope.ToolName : undefined
  const isPactServer = typeof serverName === 'string' && PACT_OWNED_MCP_SERVER_RE.test(serverName)

  for (const key in envelope) {
    if (!Object.hasOwn(envelope, key)) continue
    if (envelope[key] === undefined) continue
    if (!AGY_MCP_WRAPPER_ALLOWED_KEYS.has(key)) {
      return isPactServer ? { kind: 'invalid' } : { kind: 'passthrough' }
    }
  }
  if (
    typeof serverName !== 'string' ||
    typeof toolName !== 'string' ||
    !AGY_MCP_WRAPPER_SERVER_RE.test(serverName) ||
    !AGY_MCP_WRAPPER_TOOL_RE.test(toolName)
  ) {
    return isPactServer ? { kind: 'invalid' } : { kind: 'passthrough' }
  }
  const canonicalToolName = `${serverName}/${toolName}`
  const hasArguments = Object.hasOwn(envelope, 'Arguments') && envelope.Arguments !== undefined
  if (!hasArguments) {
    return {
      kind: 'unwrapped',
      serverName,
      toolName,
      canonicalToolName,
      argsEvidence: { kind: 'absent' },
      unwrappedArgs: undefined,
    }
  }
  if (!isPlainObject(envelope.Arguments)) {
    return { kind: 'invalid' }
  }
  const innerFp = buildCompactArgsFingerprint(envelope.Arguments, true)
  if (!innerFp) {
    return { kind: 'invalid' }
  }
  return {
    kind: 'unwrapped',
    serverName,
    toolName,
    canonicalToolName,
    argsEvidence: { kind: 'present', args: envelope.Arguments, fingerprint: innerFp },
    unwrappedArgs: envelope.Arguments,
  }
}

function resolveFrameArgsEvidence(
  frameArgs: Record<string, unknown> | undefined,
  frameRawInput: Record<string, unknown> | undefined,
):
  | { readonly kind: 'none' }
  | { readonly kind: 'conflict' }
  | {
      readonly kind: 'present'
      readonly args: Record<string, unknown>
      readonly fingerprint: CompactArgsFingerprint
    } {
  if (frameArgs === undefined && frameRawInput === undefined) {
    return { kind: 'none' }
  }
  if (frameArgs !== undefined && frameRawInput === undefined) {
    const fpArgs = buildCompactArgsFingerprint(frameArgs, true)
    return fpArgs ? { kind: 'present', args: frameArgs, fingerprint: fpArgs } : { kind: 'conflict' }
  }
  if (frameArgs === undefined && frameRawInput !== undefined) {
    const fpRaw = buildCompactArgsFingerprint(frameRawInput, true)
    return fpRaw
      ? { kind: 'present', args: frameRawInput, fingerprint: fpRaw }
      : { kind: 'conflict' }
  }
  const fpArgs = buildCompactArgsFingerprint(frameArgs!, true)
  const fpRaw = buildCompactArgsFingerprint(frameRawInput!, true)
  if (!fpArgs || !fpRaw || fingerprintsConflict(fpArgs, fpRaw)) {
    return { kind: 'conflict' }
  }
  if (fpArgs.keyDigests.size > 0 && fpRaw.keyDigests.size > 0) {
    if (fpArgs.keyDigests.size !== fpRaw.keyDigests.size) {
      return { kind: 'conflict' }
    }
    for (const [key, digest] of fpArgs.keyDigests) {
      if (fpRaw.keyDigests.get(key) !== digest) {
        return { kind: 'conflict' }
      }
    }
  }
  const merged = { ...frameRawInput!, ...frameArgs! }
  const mergedFp = mergeArgsFingerprints(fpRaw, fpArgs)
  return mergedFp.kind === 'ok' && mergedFp.fingerprint
    ? { kind: 'present', args: merged, fingerprint: mergedFp.fingerprint }
    : { kind: 'conflict' }
}

const TRAJECTORY_IDENTITY_KEYS = [
  'trajectoryId',
  'trajectory_id',
  'antigravity.google/trajectory_id',
  'root_trajectory_id',
  'antigravity.google/root_trajectory_id',
] as const

const STEP_INDEX_KEYS = ['stepIdx', 'step_idx'] as const

const SESSION_IDENTITY_KEYS = [
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id',
  'antigravity.google/conversation_id',
  'root_conversation_id',
  'antigravity.google/root_conversation_id',
  'cascadeId',
  'cascade_id',
] as const

const EXECUTION_IDENTITY_KEYS = ['executionId', 'execution_id'] as const

function extractSuppliedTrajectoryAndStepEvidence(
  containers: ReadonlyArray<Record<string, unknown> | undefined>,
): {
  readonly trajectoryId?: string
  readonly stepIdx?: number
  readonly contradicted: boolean
} {
  let trajectoryId: string | undefined
  let stepIdx: number | undefined
  let contradicted = false

  for (const container of containers) {
    if (!container) continue
    for (const key of TRAJECTORY_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (typeof raw !== 'string' || !isValidAgyTrajectoryId(raw)) {
        contradicted = true
        continue
      }
      if (trajectoryId !== undefined && trajectoryId !== raw) {
        contradicted = true
      } else {
        trajectoryId = raw
      }
    }
    for (const key of STEP_INDEX_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
        contradicted = true
        continue
      }
      if (stepIdx !== undefined && stepIdx !== raw) {
        contradicted = true
      } else {
        stepIdx = raw
      }
    }
  }

  return {
    ...(trajectoryId !== undefined ? { trajectoryId } : {}),
    ...(stepIdx !== undefined ? { stepIdx } : {}),
    contradicted,
  }
}

export function validateAgyFrame(
  ingress: Extract<AgyIngress, { kind: 'notification' | 'server_request' }>,
  expectedSessionId: string | undefined,
  pinnedTrajectory: string | undefined,
  minStepIdx: number | undefined,
): ValidatedAgyFrame {
  const message = ingress.message
  const method =
    ingress.kind === 'server_request'
      ? ingress.method
      : (asString(Reflect.get(message, 'method')) ?? '')
  const rawParams = Reflect.get(message, 'params')
  const params = isPlainObject(rawParams) ? rawParams : {}
  const rawParamsMeta = Reflect.get(params, '_meta')
  const paramsMeta = isPlainObject(rawParamsMeta) ? rawParamsMeta : undefined

  const isUpdate = ingress.kind === 'notification' && method === 'session/update'
  const isPermission = ingress.kind === 'server_request' && method === 'session/request_permission'
  const rawPayload = isUpdate
    ? Reflect.get(params, 'update')
    : isPermission
      ? Reflect.get(params, 'toolCall')
      : undefined
  const payload = isPlainObject(rawPayload) ? rawPayload : undefined
  const rawPayloadMeta = payload ? Reflect.get(payload, '_meta') : undefined
  const payloadMeta = isPlainObject(rawPayloadMeta) ? rawPayloadMeta : undefined
  const sessionUpdate = isUpdate && payload ? asString(payload.sessionUpdate) : undefined

  // 1. Full forensic session/root conversation identity check across params, payload, and _meta.
  let sawMatchingSessionId = false
  let sawForeignSessionId = false
  let sawMalformedSessionId = false
  if (rawParamsMeta !== undefined && !isPlainObject(rawParamsMeta)) {
    sawMalformedSessionId = true
  }
  if (payload && rawPayloadMeta !== undefined && !isPlainObject(rawPayloadMeta)) {
    sawMalformedSessionId = true
  }
  const suppliedSessionIds: string[] = []
  const sessionContainers: Array<Record<string, unknown> | undefined> = [
    params,
    paramsMeta,
    payload,
    payloadMeta,
  ]
  for (const container of sessionContainers) {
    if (!container) continue
    for (const key of SESSION_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        sawMalformedSessionId = true
        continue
      }
      suppliedSessionIds.push(raw)
      if (expectedSessionId !== undefined) {
        if (raw === expectedSessionId) {
          sawMatchingSessionId = true
        } else {
          sawForeignSessionId = true
        }
      }
    }
  }
  for (let i = 1; i < suppliedSessionIds.length; i += 1) {
    if (suppliedSessionIds[i] !== suppliedSessionIds[0]) {
      sawMalformedSessionId = true
    }
  }
  const sessionAttribution: ValidatedAgyFrame['sessionAttribution'] = sawMalformedSessionId
    ? 'invalid_or_conflicting'
    : sawForeignSessionId && !sawMatchingSessionId
      ? 'pure_foreign'
      : sawForeignSessionId && sawMatchingSessionId
        ? 'invalid_or_conflicting'
        : sawMatchingSessionId
          ? 'matching'
          : 'absent'
  const isAttributableToCurrentSession =
    sessionAttribution === 'matching' || sessionAttribution === 'absent'
  const hasForeignOrInvalidSessionMeta =
    sessionAttribution === 'pure_foreign' || sessionAttribution === 'invalid_or_conflicting'

  // 2. Execution ID forensic extraction.
  let executionId: string | undefined
  let executionIdInvalid = false
  for (const container of [payload, payloadMeta, params, paramsMeta]) {
    if (!container) continue
    for (const key of EXECUTION_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        executionIdInvalid = true
        continue
      }
      if (executionId !== undefined && executionId !== raw) {
        executionIdInvalid = true
      } else {
        executionId = raw
      }
    }
  }

  // 3. Trajectory ID & Step Index forensic extraction across all containers.
  const trajStep = extractSuppliedTrajectoryAndStepEvidence([
    payload,
    payloadMeta,
    params,
    paramsMeta,
  ])

  // 4. Progress tokens: inspect EVERY container slot (never short-circuit with `??`)!
  const allCanonicalTokens: string[] = []
  let suppliedCount = 0
  let hasInvalidToken = false
  let hasConflictingTokens = false
  let firstParsedToken: CanonicalProgressToken | undefined
  for (const container of [payload, payloadMeta, params, paramsMeta]) {
    if (!container || !Object.hasOwn(container, 'progressToken')) continue
    const rawPt = container.progressToken
    if (rawPt === undefined) continue
    suppliedCount += 1
    const parsedPt = canonicalizeProgressToken(rawPt)
    if (!parsedPt) {
      hasInvalidToken = true
      continue
    }
    if (!allCanonicalTokens.includes(parsedPt.canonical)) {
      allCanonicalTokens.push(parsedPt.canonical)
    }
    if (parsedPt.structured?.hasLeadingZeros) {
      hasInvalidToken = true
    }
    if (firstParsedToken === undefined) {
      firstParsedToken = parsedPt
    } else if (firstParsedToken.canonical !== parsedPt.canonical) {
      hasConflictingTokens = true
    }
  }
  const resolvedToken =
    !hasInvalidToken && !hasConflictingTokens && firstParsedToken !== undefined
      ? firstParsedToken
      : undefined

  // 5. Intra-frame structural consistency vs pinned trajectory / minStepIdx root-boundary check.
  let hasStructuralContradiction =
    trajStep.contradicted || executionIdInvalid || hasInvalidToken || hasConflictingTokens
  let contradictsRootBoundary = false
  if (trajStep.trajectoryId !== undefined && pinnedTrajectory !== undefined) {
    if (trajStep.trajectoryId !== pinnedTrajectory) {
      contradictsRootBoundary = true
    }
  }
  if (trajStep.stepIdx !== undefined && minStepIdx !== undefined) {
    if (trajStep.stepIdx < minStepIdx) {
      contradictsRootBoundary = true
    }
  }
  if (resolvedToken?.structured) {
    if (
      trajStep.trajectoryId !== undefined &&
      resolvedToken.structured.trajectoryId !== trajStep.trajectoryId
    ) {
      hasStructuralContradiction = true
    }
    if (trajStep.stepIdx !== undefined && resolvedToken.structured.stepIdx !== trajStep.stepIdx) {
      hasStructuralContradiction = true
    }
    if (
      pinnedTrajectory !== undefined &&
      resolvedToken.structured.trajectoryId !== pinnedTrajectory
    ) {
      contradictsRootBoundary = true
    }
    if (minStepIdx !== undefined && resolvedToken.structured.stepIdx < minStepIdx) {
      contradictsRootBoundary = true
    }
  }
  const rootEvidenceContradicted = hasStructuralContradiction || contradictsRootBoundary

  // 6. Tool call ID extraction.
  let toolCallId: string | undefined
  let toolCallIdInvalid = false
  if (payload) {
    const hasToolCallIdField =
      Object.hasOwn(payload, 'toolCallId') && payload.toolCallId !== undefined
    const hasIdField = Object.hasOwn(payload, 'id') && payload.id !== undefined
    const rawTcId = hasToolCallIdField ? payload.toolCallId : hasIdField ? payload.id : undefined
    if (rawTcId !== undefined) {
      if (
        typeof rawTcId !== 'string' ||
        rawTcId.length === 0 ||
        Buffer.byteLength(rawTcId, 'utf8') > AGY_MCP_MAX_TOOL_CALL_ID_BYTES
      ) {
        toolCallIdInvalid = true
      } else {
        toolCallId = rawTcId
      }
    }
    if (
      hasToolCallIdField &&
      hasIdField &&
      typeof payload.toolCallId === 'string' &&
      typeof payload.id === 'string' &&
      payload.toolCallId !== payload.id
    ) {
      toolCallIdInvalid = true
    }
  }

  // 7. Exact explicit tool name (strictly payload.name; NEVER display-only payload.kind!).
  let explicitToolName: string | undefined
  let explicitToolNameInvalid = false
  if (payload && Object.hasOwn(payload, 'name') && payload.name !== undefined) {
    if (typeof payload.name !== 'string' || payload.name.length === 0) {
      explicitToolNameInvalid = true
    } else {
      explicitToolName = payload.name.slice(0, 120)
    }
  }

  // 8. Tool status (checked on BOTH session/update AND session/request_permission!).
  const statusPresent = Boolean(
    payload && Object.hasOwn(payload, 'status') && payload.status !== undefined,
  )
  const status = statusPresent ? normalizeAcpToolStatus(payload!.status) : undefined
  const statusInvalid = statusPresent && status === undefined

  // 9. Args / rawInput forensic extraction (distinguish absent vs plain object vs explicit non-object!).
  const rawArgsPresent = Boolean(
    payload && Object.hasOwn(payload, 'args') && payload.args !== undefined,
  )
  const rawInputPresent = Boolean(
    payload && Object.hasOwn(payload, 'rawInput') && payload.rawInput !== undefined,
  )
  let frameArgs = rawArgsPresent && isPlainObject(payload!.args) ? payload!.args : undefined
  let frameRawInput =
    rawInputPresent && isPlainObject(payload!.rawInput) ? payload!.rawInput : undefined
  let argsEvidence: ValidatedAgyFrame['argsEvidence']
  if ((rawArgsPresent && !frameArgs) || (rawInputPresent && !frameRawInput)) {
    argsEvidence = { kind: 'invalid_or_conflict' }
  } else {
    const resolved = resolveFrameArgsEvidence(frameArgs, frameRawInput)
    argsEvidence =
      resolved.kind === 'none'
        ? { kind: 'absent' }
        : resolved.kind === 'present'
          ? { kind: 'present', args: resolved.args, fingerprint: resolved.fingerprint }
          : { kind: 'invalid_or_conflict' }
  }

  // 10. Antigravity >=1.5.30 wraps MCP tool invocations in `name: "call_mcp_tool"` with
  // `{ ServerName, ToolName, Arguments }`. Unwrap ONLY after strict args/rawInput agreement
  // into an injective `${ServerName}/${ToolName}` identity + inner `Arguments` fingerprint so
  // permission auto-allow, stale-server fail-closed denial, and HTTP tools/call correlation
  // validate the exact same server, tool, and arguments. Also retain structured wrapper
  // evidence on nameless frames carrying `ServerName`/`ToolName` so inherited calls verify
  // cross-frame wrapper identity instead of merging outer wrapper keys as disjoint args.
  let mcpWrapper: ValidatedAgyFrame['mcpWrapper']
  if (
    !explicitToolNameInvalid &&
    explicitToolName === 'call_mcp_tool' &&
    argsEvidence.kind === 'present'
  ) {
    const unwrapped = unwrapAgyMcpToolCallEnvelope(argsEvidence.args)
    if (unwrapped.kind === 'invalid') {
      argsEvidence = { kind: 'invalid_or_conflict' }
      mcpWrapper = { kind: 'invalid' }
    } else if (unwrapped.kind === 'unwrapped') {
      explicitToolName = unwrapped.canonicalToolName
      argsEvidence = unwrapped.argsEvidence
      frameArgs = rawArgsPresent ? unwrapped.unwrappedArgs : undefined
      frameRawInput = rawInputPresent ? unwrapped.unwrappedArgs : undefined
      mcpWrapper = {
        kind: 'valid',
        serverName: unwrapped.serverName,
        toolName: unwrapped.toolName,
        canonicalToolName: unwrapped.canonicalToolName,
        argsEvidence: unwrapped.argsEvidence,
        ...(unwrapped.unwrappedArgs !== undefined
          ? { unwrappedArgs: unwrapped.unwrappedArgs }
          : {}),
      }
    }
  } else if (
    !explicitToolNameInvalid &&
    explicitToolName === undefined &&
    argsEvidence.kind === 'present' &&
    ((Object.hasOwn(argsEvidence.args, 'ServerName') &&
      argsEvidence.args.ServerName !== undefined) ||
      (Object.hasOwn(argsEvidence.args, 'ToolName') && argsEvidence.args.ToolName !== undefined))
  ) {
    const unwrapped = unwrapAgyMcpToolCallEnvelope(argsEvidence.args)
    if (unwrapped.kind === 'unwrapped') {
      mcpWrapper = {
        kind: 'valid',
        serverName: unwrapped.serverName,
        toolName: unwrapped.toolName,
        canonicalToolName: unwrapped.canonicalToolName,
        argsEvidence: unwrapped.argsEvidence,
        ...(unwrapped.unwrappedArgs !== undefined
          ? { unwrappedArgs: unwrapped.unwrappedArgs }
          : {}),
      }
    } else {
      mcpWrapper = { kind: 'invalid' }
    }
  }

  return {
    seq: ingress.seq,
    kind: ingress.kind,
    method,
    ...(ingress.kind === 'server_request' ? { rpcId: ingress.rpcId } : {}),
    message,
    params,
    payload,
    ...(sessionUpdate !== undefined ? { sessionUpdate } : {}),
    sessionAttribution,
    isAttributableToCurrentSession,
    hasForeignOrInvalidSessionMeta,
    ...(executionId !== undefined ? { executionId } : {}),
    executionIdInvalid,
    ...(trajStep.trajectoryId !== undefined ? { trajectoryId: trajStep.trajectoryId } : {}),
    ...(trajStep.stepIdx !== undefined ? { stepIdx: trajStep.stepIdx } : {}),
    hasStructuralContradiction,
    contradictsRootBoundary,
    rootEvidenceContradicted,
    tokens: {
      suppliedCount,
      allCanonicalTokens,
      hasInvalidToken,
      hasConflictingTokens,
      ...(resolvedToken !== undefined ? { resolvedToken } : {}),
    },
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    toolCallIdInvalid,
    ...(explicitToolName !== undefined ? { explicitToolName } : {}),
    explicitToolNameInvalid,
    ...(status !== undefined ? { status } : {}),
    statusPresent,
    statusInvalid,
    argsEvidence,
    ...(mcpWrapper !== undefined ? { mcpWrapper } : {}),
    rawArgsPresent,
    rawInputPresent,
    ...(frameArgs !== undefined ? { frameArgs } : {}),
    ...(frameRawInput !== undefined ? { frameRawInput } : {}),
  }
}

/**
 * Single-pass root-boundary recheck for staged pre-bind frames: reuses the already-validated
 * identity fields and argument fingerprint without re-parsing or re-hashing the raw frame.
 */
export function recheckValidatedFrameAgainstRootBoundary(
  validated: ValidatedAgyFrame,
  pinnedTrajectory: string | undefined,
  minStepIdx: number | undefined,
): ValidatedAgyFrame {
  if (validated.contradictsRootBoundary && validated.rootEvidenceContradicted) return validated
  let contradicted = false
  if (
    validated.trajectoryId !== undefined &&
    pinnedTrajectory !== undefined &&
    validated.trajectoryId !== pinnedTrajectory
  ) {
    contradicted = true
  }
  if (
    validated.stepIdx !== undefined &&
    minStepIdx !== undefined &&
    validated.stepIdx < minStepIdx
  ) {
    contradicted = true
  }
  const structured = validated.tokens.resolvedToken?.structured
  if (structured) {
    if (pinnedTrajectory !== undefined && structured.trajectoryId !== pinnedTrajectory) {
      contradicted = true
    }
    if (minStepIdx !== undefined && structured.stepIdx < minStepIdx) {
      contradicted = true
    }
  }
  if (!contradicted) return validated
  return { ...validated, contradictsRootBoundary: true, rootEvidenceContradicted: true }
}

export type ParsedAgyPromptTerminalReply =
  | {
      readonly ok: true
      readonly stopReason: string
      readonly executionId?: string | undefined
      readonly usage?: RunUsageMetrics | undefined
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly message: string
    }

const AGY_MAX_EXECUTION_ID_BYTES = 256

/**
 * Extracts ONLY the public string `message` or bounded numeric `code` from a JSON-RPC
 * error object (discarding `data`, `headers`, and nested objects), then runs both
 * terminal failure sanitization and native permission text redaction.
 */
export function formatAgyRpcErrorMessage(rpcError: unknown, fallback: string): string {
  let rawText = ''
  if (typeof rpcError === 'string') {
    rawText = rpcError
  } else if (isPlainObject(rpcError)) {
    const msg = asString(rpcError.message)?.trim()
    const code = rpcError.code
    if (msg) {
      rawText = msg
    } else if (typeof code === 'number' && Number.isFinite(code)) {
      rawText = `Antigravity RPC error (${code}).`
    } else if (typeof code === 'string' && code.trim()) {
      rawText = `Antigravity RPC error (${code.trim().slice(0, 64)}).`
    }
  }
  const sanitized = safeNativePermissionText(
    sanitizeNativeTerminalFailure(rawText, 240),
    240,
  ).trim()
  return sanitized || fallback
}

const AGY_MISSING_SUBJECT =
  '(?:the\\s+)?(?:saved\\s+)?(?:native\\s+)?(?:session|conversation|trajectory|cascade)(?!\\/)'
const AGY_MISSING_PREDICATE =
  '(?:was\\s+|has\\s+been\\s+|is\\s+)?(?:not\\s+found|does\\s+not\\s+exist|no\\s+longer\\s+exists|cannot\\s+be\\s+found|deleted|removed)'
const AGY_MISSING_ID_TOKEN = '["\'`]?([A-Za-z0-9._:-]{1,128})["\'`]?'
const AGY_IDLESS_MISSING_PATTERNS = [
  new RegExp(`^${AGY_MISSING_SUBJECT}\\s+${AGY_MISSING_PREDICATE}[.!]?$`, 'iu'),
  new RegExp(
    `^(?:unknown\\s+${AGY_MISSING_SUBJECT}|no\\s+${AGY_MISSING_SUBJECT}\\s+found)[.!]?$`,
    'iu',
  ),
] as const
const AGY_ID_BEARING_MISSING_PATTERNS = [
  new RegExp(
    `^${AGY_MISSING_SUBJECT}\\s+(?:id\\s*[:=]?\\s*)?${AGY_MISSING_ID_TOKEN}\\s+${AGY_MISSING_PREDICATE}[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^${AGY_MISSING_SUBJECT}\\s+${AGY_MISSING_PREDICATE}\\s*(?:[:=]\\s*(?:(?:session|conversation|trajectory|cascade)?\\s*id\\s*[:=]\\s*)?|for\\s+(?:(?:session|conversation|trajectory|cascade)\\s+)?(?:id\\s*[:=]?\\s*)?)${AGY_MISSING_ID_TOKEN}[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^${AGY_MISSING_SUBJECT}\\s+${AGY_MISSING_PREDICATE}\\s*\\(\\s*(?:(?:session|conversation|trajectory|cascade)?\\s*id\\s*[:=]\\s*)?${AGY_MISSING_ID_TOKEN}\\s*\\)[.!]?$`,
    'iu',
  ),
  new RegExp(
    `^(?:unknown\\s+${AGY_MISSING_SUBJECT}(?:\\s+id)?(?:\\s*[:=]\\s*|\\s+)|no\\s+${AGY_MISSING_SUBJECT}\\s+found\\s*(?:for\\s+(?:(?:session|conversation|trajectory|cascade)\\s+)?(?:id\\s*[:=]?\\s*)?|[:=]\\s*))${AGY_MISSING_ID_TOKEN}[.!]?$`,
    'iu',
  ),
] as const

/** Strict classifier confirming `session/load` rejected because the saved AGY session is genuinely missing. */
export function isAgyMissingSessionLoadError(
  rawMessage: string,
  rpcCode?: unknown,
  expectedSessionId?: string,
): boolean {
  if (
    rpcCode === -32_601 ||
    rpcCode === -32_602 ||
    /\bmethod\s+not\s+found\b/iu.test(rawMessage) ||
    /\binvalid\s+params?\b/iu.test(rawMessage) ||
    /\b(?:missing|required)\b[^\n]*\b(?:param(?:eter)?|field|argument|(?:session|conversation|trajectory|cascade)[\s_-]*id|config(?:uration)?|credential|token|key|option|setting|model|env(?:ironment)?|tool|file|path|schema|provider)\b|\b(?:session|conversation|trajectory|cascade)[\s_-]*id\b[^\n]*\b(?:missing|required)\b/iu.test(
      rawMessage,
    ) ||
    /\b(?:session|conversation|trajectory|cascade)\s+(?:file|path|dir(?:ectory)?|folder|config(?:uration)?|metadata|index)\b/iu.test(
      rawMessage,
    ) ||
    /\b(?:mcp|oauth|auth|http|cookie|login|browser)\b[^\n]*\bsession\b/iu.test(rawMessage)
  ) {
    return false
  }
  // Strip leading RPC method prefixes (e.g. `session/load failed: ...`) and require a full-statement
  // positive match so missing parameters, file errors, or unconsumed foreign-ID suffixes never match.
  const trimmed = rawMessage.trim()
  if (!trimmed || /[\r\n]/u.test(trimmed)) return false
  const body = trimmed
    .replace(/^(?:session\/load\s*(?:failed|error)?\s*[:\-–—]\s*)+/iu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!body) return false
  if (AGY_IDLESS_MISSING_PATTERNS.some((pattern) => pattern.test(body))) {
    return true
  }
  if (!expectedSessionId) return false
  for (const pattern of AGY_ID_BEARING_MISSING_PATTERNS) {
    const match = pattern.exec(body)
    const rawCandidate = match?.[1]
    if (!rawCandidate) continue
    if (
      rawCandidate === expectedSessionId ||
      (rawCandidate.endsWith('.') &&
        !expectedSessionId.endsWith('.') &&
        rawCandidate.slice(0, -1) === expectedSessionId)
    ) {
      return true
    }
    return false
  }
  return false
}

/**
 * Classifies an Antigravity ACP `session/load` error without conflating auth, quota,
 * permission, transport, or protocol failures with a deleted/missing native session.
 */
export function classifyAgySessionLoadError(
  loadError: unknown,
  expectedSessionId: string,
): AgentExecutionError {
  if (!loadError) {
    return new AgentExecutionError(
      'protocol_error',
      'Antigravity returned an invalid session/load response.',
      false,
    )
  }
  const formatted = formatAgyRpcErrorMessage(
    loadError,
    'Antigravity could not load the saved native session.',
  )
  const rawMessage =
    typeof loadError === 'string'
      ? loadError
      : isPlainObject(loadError)
        ? (asString(loadError.message)?.trim() ?? formatted)
        : formatted
  const rpcCode = isPlainObject(loadError) ? loadError.code : undefined
  if (
    rpcCode === -32_601 ||
    rpcCode === -32_602 ||
    /\bmethod\s+not\s+found\b|\binvalid\s+params?\b/iu.test(rawMessage)
  ) {
    return new AgentExecutionError('protocol_error', formatted, false)
  }
  const classified = classifyAgentError(new Error(rawMessage))
  if (
    classified.kind === 'authentication_required' ||
    classified.kind === 'quota_or_rate_limit' ||
    classified.kind === 'permission_blocked' ||
    classified.kind === 'transient_transport' ||
    classified.kind === 'context_limit'
  ) {
    return new AgentExecutionError(classified.kind, formatted, classified.retryable)
  }
  if (isAgyMissingSessionLoadError(rawMessage, rpcCode, expectedSessionId)) {
    return new AgentExecutionError('context_resume_failed', formatted, false)
  }
  return new AgentExecutionError('protocol_error', formatted, false)
}

export function validateAgyResponseSessionIdentity(
  rpcResult: Record<string, unknown>,
  expectedSessionId: string | undefined,
  methodLabel: string,
):
  | { readonly ok: true; readonly sessionId?: string }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const rawMeta: unknown = Object.hasOwn(rpcResult, '_meta')
    ? Reflect.get(rpcResult, '_meta')
    : undefined
  if (rawMeta !== undefined && !isPlainObject(rawMeta)) {
    const message = `Antigravity returned a ${methodLabel} result with malformed _meta.`
    return { ok: false, reason: message, message }
  }
  const containers: Array<Record<string, unknown> | undefined> = [
    rpcResult,
    isPlainObject(rawMeta) ? rawMeta : undefined,
  ]
  let seenSessionId: string | undefined
  for (const container of containers) {
    if (!container) continue
    for (const key of SESSION_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        const message = `Antigravity returned a ${methodLabel} result with invalid session identity.`
        return { ok: false, reason: message, message }
      }
      if (expectedSessionId !== undefined && raw !== expectedSessionId) {
        const message = `Antigravity returned a ${methodLabel} result for a different native session identity.`
        return { ok: false, reason: message, message }
      }
      if (seenSessionId !== undefined && seenSessionId !== raw) {
        const message = `Antigravity returned a ${methodLabel} result with conflicting session aliases.`
        return { ok: false, reason: message, message }
      }
      seenSessionId = raw
    }
  }
  return { ok: true, ...(seenSessionId ? { sessionId: seenSessionId } : {}) }
}

export function parseAgyPromptTerminalReply(
  res: object | undefined,
  expectedSessionId: string | undefined,
): ParsedAgyPromptTerminalReply {
  const rpcError = res ? Reflect.get(res, 'error') : undefined
  const rpcResult = res ? Reflect.get(res, 'result') : undefined
  if (rpcError || !isPlainObject(rpcResult)) {
    return {
      ok: false,
      reason: 'Antigravity returned an invalid session/prompt response.',
      message: rpcError
        ? formatAgyRpcErrorMessage(rpcError, 'Antigravity returned a session/prompt error.')
        : 'Antigravity returned an invalid session/prompt result.',
    }
  }
  const rawStopReason = asString(rpcResult.stopReason)?.trim()
  if (!rawStopReason || !VALID_ACP_STOP_REASONS.has(rawStopReason)) {
    return {
      ok: false,
      reason: 'Antigravity returned a session/prompt result without a valid stopReason.',
      message: rawStopReason
        ? `Antigravity returned an unrecognized session/prompt stopReason "${safeNativePermissionText(rawStopReason, 80)}".`
        : 'Antigravity returned a session/prompt result without a stopReason.',
    }
  }
  const identityCheck = validateAgyResponseSessionIdentity(
    rpcResult,
    expectedSessionId,
    'session/prompt',
  )
  if (!identityCheck.ok) return identityCheck
  const rawMeta: unknown = Object.hasOwn(rpcResult, '_meta')
    ? Reflect.get(rpcResult, '_meta')
    : undefined
  const containers: Array<Record<string, unknown> | undefined> = [
    rpcResult,
    isPlainObject(rawMeta) ? rawMeta : undefined,
  ]
  let executionId: string | undefined
  for (const container of containers) {
    if (!container) continue
    for (const key of EXECUTION_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (
        typeof raw !== 'string' ||
        raw.trim().length === 0 ||
        Buffer.byteLength(raw, 'utf8') > AGY_MAX_EXECUTION_ID_BYTES
      ) {
        return {
          ok: false,
          reason:
            'Antigravity returned a session/prompt result with an invalid or oversized execution_id.',
          message:
            'Antigravity returned a session/prompt result with an invalid or oversized execution_id.',
        }
      }
      if (executionId !== undefined && executionId !== raw) {
        return {
          ok: false,
          reason:
            'Antigravity returned a session/prompt result with conflicting executionId / execution_id aliases.',
          message:
            'Antigravity returned a session/prompt result with conflicting executionId / execution_id aliases.',
        }
      }
      executionId = raw
    }
  }
  const rawPromptUsage = isPlainObject(rpcResult.usage)
    ? rpcResult.usage
    : isPlainObject(rawMeta) && isPlainObject(rawMeta.usage)
      ? rawMeta.usage
      : undefined
  const usage = rawPromptUsage ? extractAgyUsageUpdate(rawPromptUsage) : undefined
  return {
    ok: true,
    stopReason: rawStopReason,
    ...(executionId !== undefined ? { executionId } : {}),
    ...(usage !== undefined ? { usage } : {}),
  }
}

export interface ValidatedBackgroundOwnership {
  readonly valid: boolean
  readonly executionId?: string | undefined
  readonly trajectoryId?: string | undefined
  readonly stepIdx?: number | undefined
}

export function validateBackgroundUpdateForRun(
  params: Record<string, unknown>,
  update: Record<string, unknown>,
  trackedRun: Pick<
    ActiveAgyRun,
    'nativeSessionId' | 'providerExecutionId' | 'knownForeignExecutionIds'
  >,
  pinnedTrajectory: string | undefined,
  minStepIdx: number | undefined,
): ValidatedBackgroundOwnership {
  const rawParamsMeta: unknown = Object.hasOwn(params, '_meta')
    ? Reflect.get(params, '_meta')
    : undefined
  const rawUpdateMeta: unknown = Object.hasOwn(update, '_meta')
    ? Reflect.get(update, '_meta')
    : undefined
  if (
    (rawParamsMeta !== undefined && !isPlainObject(rawParamsMeta)) ||
    (rawUpdateMeta !== undefined && !isPlainObject(rawUpdateMeta))
  ) {
    return { valid: false }
  }
  const paramsMeta = isPlainObject(rawParamsMeta) ? rawParamsMeta : undefined
  const updateMeta = isPlainObject(rawUpdateMeta) ? rawUpdateMeta : undefined
  const containers = [update, updateMeta, params, paramsMeta]
  for (const container of containers) {
    if (!container) continue
    for (const key of SESSION_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (
        typeof raw !== 'string' ||
        raw.trim().length === 0 ||
        raw !== trackedRun.nativeSessionId
      ) {
        return { valid: false }
      }
    }
  }
  let executionId: string | undefined
  for (const container of containers) {
    if (!container) continue
    for (const key of EXECUTION_IDENTITY_KEYS) {
      if (!Object.hasOwn(container, key)) continue
      const raw = container[key]
      if (raw === undefined) continue
      if (
        typeof raw !== 'string' ||
        raw.trim().length === 0 ||
        Buffer.byteLength(raw, 'utf8') > AGY_MAX_EXECUTION_ID_BYTES
      ) {
        return { valid: false }
      }
      if (executionId !== undefined && executionId !== raw) {
        return { valid: false }
      }
      executionId = raw
    }
  }
  if (executionId !== undefined) {
    if (trackedRun.knownForeignExecutionIds.has(executionId)) {
      return { valid: false }
    }
    if (
      trackedRun.providerExecutionId !== undefined &&
      executionId !== trackedRun.providerExecutionId
    ) {
      return { valid: false }
    }
  }
  const trajStep = extractSuppliedTrajectoryAndStepEvidence(containers)
  if (trajStep.contradicted) {
    return { valid: false }
  }
  if (
    trajStep.trajectoryId !== undefined &&
    pinnedTrajectory !== undefined &&
    trajStep.trajectoryId !== pinnedTrajectory
  ) {
    return { valid: false }
  }
  if (trajStep.stepIdx !== undefined && minStepIdx !== undefined && trajStep.stepIdx < minStepIdx) {
    return { valid: false }
  }

  // Validate progressToken under the exact same rules as foreground frames.
  let firstParsedToken: CanonicalProgressToken | undefined
  for (const container of containers) {
    if (!container || !Object.hasOwn(container, 'progressToken')) continue
    const rawPt = container.progressToken
    if (rawPt === undefined) continue
    const parsedPt = canonicalizeProgressToken(rawPt)
    if (!parsedPt || parsedPt.structured?.hasLeadingZeros) {
      return { valid: false }
    }
    if (firstParsedToken === undefined) {
      firstParsedToken = parsedPt
    } else if (firstParsedToken.canonical !== parsedPt.canonical) {
      return { valid: false }
    }
  }
  if (firstParsedToken?.structured) {
    if (
      trajStep.trajectoryId !== undefined &&
      firstParsedToken.structured.trajectoryId !== trajStep.trajectoryId
    ) {
      return { valid: false }
    }
    if (
      trajStep.stepIdx !== undefined &&
      firstParsedToken.structured.stepIdx !== trajStep.stepIdx
    ) {
      return { valid: false }
    }
    if (
      pinnedTrajectory !== undefined &&
      firstParsedToken.structured.trajectoryId !== pinnedTrajectory
    ) {
      return { valid: false }
    }
    if (minStepIdx !== undefined && firstParsedToken.structured.stepIdx < minStepIdx) {
      return { valid: false }
    }
  }

  const effectiveTrajectoryId = trajStep.trajectoryId ?? firstParsedToken?.structured?.trajectoryId
  const effectiveStepIdx = trajStep.stepIdx ?? firstParsedToken?.structured?.stepIdx
  return {
    valid: true,
    ...(executionId !== undefined ? { executionId } : {}),
    ...(effectiveTrajectoryId !== undefined ? { trajectoryId: effectiveTrajectoryId } : {}),
    ...(effectiveStepIdx !== undefined ? { stepIdx: effectiveStepIdx } : {}),
  }
}

export interface CompactPostCutoffBackgroundRecord {
  readonly ownership: {
    readonly executionId?: string | undefined
    readonly trajectoryId?: string | undefined
    readonly stepIdx?: number | undefined
  }
  readonly sessionUpdate: string
  readonly status?: string | undefined
  readonly outOfTurn: boolean
  readonly taskId?: string | undefined
  readonly eventTaskId?: string | undefined
  readonly launchTaskId?: string | undefined
  readonly isDaemonLaunchMetadata: boolean
  readonly toolCallId?: string | undefined
  readonly explicitMsgId?: string | undefined
  readonly rawText?: string | undefined
}

export function buildCompactPostCutoffBackgroundRecord(
  update: Record<string, unknown>,
  ownership: ValidatedBackgroundOwnership,
): CompactPostCutoffBackgroundRecord | undefined {
  const sessionUpdate = asString(update.sessionUpdate)
  if (!sessionUpdate) return undefined
  const status = asString(update.status)
  const outOfTurn = update.outOfTurn === true
  const rawOutput = isPlainObject(update.rawOutput) ? update.rawOutput : undefined
  const rawArgs = isPlainObject(update.args)
    ? update.args
    : isPlainObject(update.rawInput)
      ? update.rawInput
      : undefined
  const toolName = asString(update.name ?? update.toolName)
  const eventTaskId = asString(update.taskId ?? update.backgroundTaskId)
  const launchTaskId = rawOutput
    ? asString(rawOutput.taskId ?? rawOutput.backgroundTaskId)
    : undefined
  const taskId = eventTaskId ?? launchTaskId
  const isDaemonLaunchMetadata =
    launchTaskId !== undefined ||
    (toolName === 'run_command' && rawArgs?.IsDaemon === true) ||
    toolName === 'schedule'
  const toolCallId = asString(update.toolCallId ?? update.id)
  const explicitMsgId = asString(update.messageId ?? update.stepId)
  const isOutOfTurnCompletion =
    (sessionUpdate === 'agent_message_chunk' && outOfTurn) ||
    sessionUpdate === 'background_task_completed' ||
    (sessionUpdate === 'tool_call_update' && status === 'completed' && outOfTurn)
  const rawText = isOutOfTurnCompletion
    ? isPlainObject(update.content)
      ? asString(update.content.text)
      : asString(update.text ?? update.summary)
    : undefined
  return {
    ownership: {
      ...(ownership.executionId !== undefined ? { executionId: ownership.executionId } : {}),
      ...(ownership.trajectoryId !== undefined ? { trajectoryId: ownership.trajectoryId } : {}),
      ...(ownership.stepIdx !== undefined ? { stepIdx: ownership.stepIdx } : {}),
    },
    sessionUpdate,
    ...(status !== undefined ? { status } : {}),
    outOfTurn,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(eventTaskId !== undefined ? { eventTaskId } : {}),
    ...(launchTaskId !== undefined ? { launchTaskId } : {}),
    isDaemonLaunchMetadata,
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(explicitMsgId !== undefined ? { explicitMsgId } : {}),
    ...(rawText !== undefined ? { rawText } : {}),
  }
}

export function estimateCompactBackgroundRecordBytes(
  record: CompactPostCutoffBackgroundRecord,
): number {
  let bytes = 256
  const charge = (val: string | undefined): void => {
    if (val !== undefined) bytes += Buffer.byteLength(val, 'utf8') * 2 + 16
  }
  charge(record.ownership.executionId)
  charge(record.ownership.trajectoryId)
  charge(record.sessionUpdate)
  charge(record.status)
  // B-F12: Charge every distinct retained task identity string once (eventTaskId, launchTaskId, taskId).
  charge(record.eventTaskId)
  if (record.launchTaskId !== record.eventTaskId) {
    charge(record.launchTaskId)
  }
  if (record.taskId !== record.eventTaskId && record.taskId !== record.launchTaskId) {
    charge(record.taskId)
  }
  charge(record.toolCallId)
  charge(record.explicitMsgId)
  charge(record.rawText)
  return bytes
}

// A permission follow-up can omit args already verified for this exact ACP call.
export function validTaskPermission(
  tool: string | undefined,
  evidence: ValidatedAgyFrame['argsEvidence'],
  previous?: {
    mergedArgs?: Record<string, unknown> | undefined
    argsConflicted?: boolean | undefined
  },
): boolean {
  if (!tool || !isTaskTool(tool)) return true
  if (previous?.argsConflicted || evidence.kind === 'invalid_or_conflict') return false
  const prior = previous?.mergedArgs
  const args = evidence.kind === 'present' ? evidence.args : undefined
  const merged = mergePlainArgsRecords(prior, args ?? {})
  if (merged.kind === 'conflict') return false
  const { toolSummary: _summary, ...input } = merged.args
  return taskInputSchemas[tool].safeParse(input).success
}

export type AcpMcpCallLifecycle = 'open' | 'completed' | 'failed' | 'revoked'

export interface ActiveAcpMcpCall {
  readonly toolCallId: string
  readonly toolName: string
  lifecycle: AcpMcpCallLifecycle
  sawPreTerminal: boolean
  promoted?: boolean | undefined
  trajectoryId?: string | undefined
  stepIdx?: number | undefined
  argsFingerprint: CompactArgsFingerprint | undefined
  terminalArgsFingerprint?: CompactArgsFingerprint | undefined
  explicitProgressToken: string | undefined
  correlatedProgressToken: string | undefined
  claimedViaTokenless?: boolean | undefined
  claimedHttpArgsFingerprint: CompactArgsFingerprint | undefined
}

export type TokenLedgerEntry =
  | { readonly kind: 'in_flight_http' }
  | { readonly kind: 'non_mcp' }
  | { readonly kind: 'claimed'; ownerKey: string }
  | { readonly kind: 'consumed' }

export interface ProvisionalTokenOwner {
  readonly toolName: string
  readonly httpFingerprint: CompactArgsFingerprint
}

export type StagedMcpOutcomeKind =
  | { type: 'code_trail'; trail: import('@pact/contracts').CodeTrail }
  | { type: 'title'; title: string }
  | { type: 'review'; observation: CollaborationReviewObservation }
  | { type: 'input_result'; observation: CollaborationInputObservation }
  | { type: 'retain_plan' }
  | { type: 'publish_plan_chunk'; offset: number; byteLength: number; complete: boolean }
  | {
      type: 'delegate_role'
      args: DelegateRoleInput
      capability?: 'read_only' | 'write' | undefined
      resumeNativeSessionId?: string | undefined
    }

export interface StagedMcpOutcomeRecord {
  ownerKey: string
  readonly progressToken: string
  readonly httpFingerprint: CompactArgsFingerprint
  readonly kind: StagedMcpOutcomeKind
  readonly payloadBytes: number
}

export type PromotedMcpOutcome =
  | { type: 'code_trail'; trail: import('@pact/contracts').CodeTrail }
  | { type: 'title'; title: string }
  | { type: 'review'; observation: CollaborationReviewObservation }
  | { type: 'input_result'; observation: CollaborationInputObservation }
  | { type: 'retain_plan' }
  | { type: 'publish_plan'; markdown: string; finalToolCallId: string }
  | { type: 'publish_plan_failed'; reason: string }
  | { type: 'delegate_role'; nativeCallId: string; args: DelegateRoleInput }

export function computePlanConversionWorkspaceBytes(totalPlanBytes: number): number {
  // Budget temporary merged UTF-8 buffer (`totalPlanBytes`) + worst-case UTF-16 decoded string (`totalPlanBytes * 2`) + header.
  return totalPlanBytes + totalPlanBytes * 2 + 64
}

export function computeRetainedPlanTextBytes(text: string): number {
  return text.length * 2 + 64
}

export interface PendingPlanChunk {
  ownerKey: string
  readonly offset: number
  readonly bytes: Buffer
  readonly hasNonWhitespace: boolean
  readonly complete: boolean
  confirmed: boolean
  confirmedToolCallId?: string | undefined
  invalidated: boolean
}

function estimateJsStringBytes(value: string | undefined): number {
  return value ? Math.max(Buffer.byteLength(value, 'utf8'), value.length * 2) : 0
}

function estimateJsStringListBytes(values: readonly string[] | undefined): number {
  return values ? values.reduce((total, entry) => total + estimateJsStringBytes(entry) + 16, 32) : 0
}

export function estimateStagedOutcomePayloadBytes(kind: StagedMcpOutcomeKind): number {
  switch (kind.type) {
    case 'code_trail': {
      const encoded = JSON.stringify(kind.trail)
      return Buffer.byteLength(encoded) + encoded.length * 2 + 64
    }
    case 'title':
      return Buffer.byteLength(kind.title, 'utf8') + 32
    case 'review':
    case 'input_result': {
      const encoded = JSON.stringify(kind.observation)
      return Buffer.byteLength(encoded, 'utf8') + encoded.length * 2 + 64
    }
    case 'delegate_role': {
      return (
        128 +
        estimateJsStringBytes(kind.args.roleSlug) +
        estimateJsStringBytes(kind.args.goal) +
        estimateJsStringBytes(kind.args.doneCriteria) +
        estimateJsStringBytes(kind.args.brief) +
        estimateJsStringBytes(kind.args.deliveryMode) +
        estimateJsStringBytes(kind.args.resumeDelegationId) +
        estimateJsStringBytes(kind.resumeNativeSessionId) +
        estimateJsStringListBytes(kind.args.contextRefs) +
        estimateJsStringListBytes(kind.args.suggestedPaths)
      )
    }
    case 'retain_plan':
    case 'publish_plan_chunk':
      return 48
    default:
      return 48
  }
}

export type AcpToolCallAdmissionResult = 'admitted' | 'already_retired' | 'rejected_capacity'

export type RootProofCheckResult =
  | 'ok'
  | 'wait'
  | { readonly kind: 'reject'; readonly error: string }

export type HttpClaimAttempt =
  | { readonly kind: 'claimed'; readonly ownerKey: string }
  | { readonly kind: 'wait' }
  | { readonly kind: 'reject'; readonly error: string }
