import type { SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'

import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import {
  claudePlanCheckpointReplySchema,
  claudePlanCheckpointWorkingBytes,
} from '@pact/contracts/claude-plan-checkpoint'

import type {
  NativeForkAnswerResult,
  NativeForkFileInput,
  NativeForkFileResult,
  NativeSeedVerificationResult,
  NativeSessionExistenceResult,
} from './native-fork-files'

import { ClaudeAnswerAssembler } from './claude-answer-assembler'
import {
  ClaudeNativePlan,
  claudePlanInputFingerprint,
  claudePlanSubmissionFingerprint,
  type ClaudePlanBinding,
} from './claude-native-plan'
import {
  assertObject,
  canonicalHash,
  isInsideRoot,
  isObject,
  isStableIdentity,
  MAX_BYTES,
  MAX_RECORDS,
  prepareSerializedTranscriptOutput,
  publishAtomicClaudeForkFile,
  readTranscriptRecords,
  UUID_PATTERN,
  verifyInterruptedClaudeForkStagingLink,
  type RecordValue,
} from './native-transcript-io'
import { NATIVE_OWNER_WORKING_BYTES } from './native-working-memory'

export interface ClaudeForkWorkerHost {
  requestPlanCheckpointReply(): Promise<unknown>
  publishForkCandidate(result: NativeForkFileResult): Promise<void>
}

export type ClaudeNativeForkResult =
  | NativeForkFileResult
  | NativeForkAnswerResult
  | NativeSeedVerificationResult
  | NativeSessionExistenceResult

const UNSUPPORTED_FORK_CONTEXT =
  'The Native Fork candidate contains an additional turn or unsupported context change after its frozen cutoff.'

function decodeClaudeEntry(value: RecordValue, nativeSessionId: string): SessionStoreEntry {
  // Only verified bookkeeping may carry opaque IDs instead of chain UUIDs.
  if (value.type === 'tools-used' || value.type === 'api-request-route') {
    if (!isClaudeResumeMetadata(value, nativeSessionId)) throw new Error(UNSUPPORTED_FORK_CONTEXT)
    return { ...value }
  }
  if (
    typeof value.type !== 'string' ||
    (value.uuid != null && (typeof value.uuid !== 'string' || !UUID_PATTERN.test(value.uuid))) ||
    (value.timestamp != null && typeof value.timestamp !== 'string')
  )
    throw new Error('Invalid native SDK store entry.')
  return { ...value, type: value.type }
}

const claudeAccountingNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e15

/** Claude writes this bookkeeping on an empty-input resume as well as real Turns. */
function isClaudeCostState(entry: RecordValue, nativeSessionId: string): boolean {
  const totals = [
    'totalCostUSD',
    'totalAPIDuration',
    'totalAPIDurationWithoutRetries',
    'totalToolDuration',
    'totalLinesAdded',
    'totalLinesRemoved',
    'totalDuration',
    'startTime',
  ]
  const allowed = new Set(['type', 'sessionId', 'modelUsage', 'hasUnknownModelCost', ...totals])
  if (
    entry.type !== 'cost-state' ||
    entry.sessionId !== nativeSessionId ||
    Object.keys(entry).some((key) => !allowed.has(key)) ||
    !totals.every((key) => claudeAccountingNumber(entry[key])) ||
    !claudeAccountingNumber(entry.totalCostUSD) ||
    entry.totalCostUSD > 1e9 ||
    (entry.hasUnknownModelCost !== undefined && typeof entry.hasUnknownModelCost !== 'boolean') ||
    !isObject(entry.modelUsage)
  )
    return false
  const models = Object.keys(entry.modelUsage)
  if (models.length > MAX_RECORDS) return false
  const tokenFields = [
    'inputTokens',
    'outputTokens',
    'cacheReadInputTokens',
    'cacheCreationInputTokens',
  ]
  const usageFields = [...tokenFields, 'webSearchRequests', 'costUSD']
  const tokenTotals = [0, 0, 0, 0]
  for (const model of models) {
    if (!model.length || model.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(model)) return false
    const usage = entry.modelUsage[model]
    if (
      !isObject(usage) ||
      !usageFields.every((key) => claudeAccountingNumber(usage[key])) ||
      (usage.thinkingTokens !== undefined && !claudeAccountingNumber(usage.thinkingTokens)) ||
      Object.keys(usage).some((key) => !usageFields.includes(key) && key !== 'thinkingTokens')
    )
      return false
    for (const [index, key] of tokenFields.entries()) {
      tokenTotals[index] = tokenTotals[index]! + Number(usage[key])
      if (tokenTotals[index] > 1e15) return false
    }
  }
  return true
}

function isMetadataString(value: unknown, limit: number): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= limit &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  )
}

function hasResumeMetadataShape(
  entry: RecordValue,
  nativeSessionId: string,
  ...fields: string[]
): boolean {
  return (
    entry.sessionId === nativeSessionId &&
    Object.keys(entry).every(
      (key) =>
        key === 'type' ||
        key === 'sessionId' ||
        fields.includes(key) ||
        ((key === 'uuid' || key === 'timestamp') && isMetadataString(entry[key], 128)),
    )
  )
}

function isClaudeToolsUsed(entry: RecordValue, nativeSessionId: string): boolean {
  return (
    entry.type === 'tools-used' &&
    hasResumeMetadataShape(entry, nativeSessionId, 'tools') &&
    Array.isArray(entry.tools) &&
    entry.tools.length <= 256 &&
    entry.tools.every((tool) => isMetadataString(tool, 256))
  )
}

function isClaudeApiRequestRoute(entry: RecordValue, nativeSessionId: string): boolean {
  return (
    entry.type === 'api-request-route' &&
    hasResumeMetadataShape(entry, nativeSessionId, 'provider', 'credential') &&
    isMetadataString(entry.provider, 256) &&
    Object.hasOwn(entry, 'credential') &&
    typeof entry.credential === 'string' &&
    (entry.credential === '' || isMetadataString(entry.credential, 256))
  )
}

function isClaudeResumeMetadata(
  entry: RecordValue,
  nativeSessionId: string,
): entry is SessionStoreEntry {
  return (
    isClaudeToolsUsed(entry, nativeSessionId) || isClaudeApiRequestRoute(entry, nativeSessionId)
  )
}
function claudeRoot(): string {
  const configurationRoot = process.env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude')
  if (!isAbsolute(configurationRoot))
    throw new Error(
      'The configured Claude native storage root is not absolute; its scope cannot be verified.',
    )
  return join(configurationRoot, 'projects')
}

function normalizeClaudeForkEntries(
  entries: RecordValue[],
  nativeSessionId: string,
  idMap: Array<[string, string]>,
): RecordValue[] {
  const inverse = new Map(idMap.map(([source, target]) => [target, source]))
  const reference = (value: unknown): unknown =>
    typeof value === 'string' ? (inverse.get(value) ?? value) : value
  const fields = (value: unknown, names: readonly string[]): unknown => {
    if (!isObject(value)) return value
    const result = { ...value }
    for (const name of names)
      if (name in result)
        result[name] = Array.isArray(result[name])
          ? result[name].map(reference)
          : reference(result[name])
    return result
  }
  return entries
    .filter((entry) => entry.type !== 'custom-title')
    .map((entry) => {
      const result = Object.fromEntries(Object.entries(entry))
      for (const key of [
        'forkedFrom',
        'teamName',
        'agentName',
        'sessionKind',
        'slug',
        'sourceToolAssistantUUID',
      ])
        delete result[key]
      const chainRecord = ['user', 'assistant', 'system', 'attachment'].includes(
        String(result.type),
      )
      if (!chainRecord || result.uuid === idMap.at(-1)?.[1]) delete result.timestamp
      if (!chainRecord) delete result.uuid
      for (const key of ['uuid', 'parentUuid', 'logicalParentUuid'])
        if (key in result) result[key] = reference(result[key])
      if (result.sessionId === nativeSessionId) result.sessionId = '$session'
      if (result.type === 'attachment' && isObject(result.attachment)) {
        const attachment = { ...result.attachment }
        if ('source_uuid' in attachment) attachment.source_uuid = reference(attachment.source_uuid)
        if (
          attachment.type === 'deferred_tools_record' &&
          Array.isArray(attachment.nameOnlyAnnouncements)
        )
          attachment.nameOnlyAnnouncements = attachment.nameOnlyAnnouncements.map(reference)
        result.attachment = attachment
      }
      if (result.type === 'system' && isObject(result.compactMetadata)) {
        const metadata = { ...result.compactMetadata }
        if ('preservedMessages' in metadata)
          metadata.preservedMessages = fields(metadata.preservedMessages, [
            'anchorUuid',
            'uuids',
            'allUuids',
          ])
        if ('preservedSegment' in metadata)
          metadata.preservedSegment = fields(metadata.preservedSegment, [
            'headUuid',
            'anchorUuid',
            'tailUuid',
          ])
        result.compactMetadata = metadata
      }
      // Message/tool/reasoning bodies stay byte-for-byte semantic values. Never
      // remap arbitrary strings merely because they equal a transcript UUID.
      return result
    })
}

function isRealUserInput(entry: RecordValue): boolean {
  if (entry.type !== 'user' || entry.isMeta) return false
  const content = assertObject(entry.message).content
  return (
    !Array.isArray(content) ||
    !content.length ||
    !content.every((block) => assertObject(block).type === 'tool_result')
  )
}

function isQueuedCommandInputAttachment(
  entry: RecordValue,
): entry is RecordValue & { uuid: string; attachment: RecordValue } {
  if (
    entry.type !== 'attachment' ||
    entry.isSidechain ||
    entry.isMeta ||
    !isObject(entry.attachment) ||
    entry.attachment.type !== 'queued_command' ||
    entry.attachment.isMeta === true ||
    entry.attachment.commandMode === 'task-notification' ||
    (isObject(entry.attachment.origin) && entry.attachment.origin.kind === 'task-notification') ||
    (isObject(entry.attachment.forwardedIntent) &&
      typeof entry.attachment.forwardedIntent.lineage === 'string' &&
      entry.attachment.forwardedIntent.lineage.length > 0)
  )
    return false
  // A malformed input must not disappear from the sequence of turn boundaries.
  if (typeof entry.uuid !== 'string' || !UUID_PATTERN.test(entry.uuid))
    throw new Error('Invalid Claude queued command UUID.')
  return true
}

function resolveNativeUserInput(entry: RecordValue) {
  if (isQueuedCommandInputAttachment(entry)) {
    const source = entry.attachment.source_uuid
    return {
      physicalUuid: entry.uuid,
      sourceUuid:
        typeof source === 'string' && UUID_PATTERN.test(source) && source !== entry.uuid
          ? source
          : undefined,
    }
  }
  if (!isRealUserInput(entry)) return undefined
  if (typeof entry.uuid !== 'string' || !UUID_PATTERN.test(entry.uuid))
    throw new Error('The Claude native input has no valid UUID.')
  return { physicalUuid: entry.uuid, sourceUuid: undefined }
}

// SDK lineage maps physical nodes. A queued command also retains its original request UUID.
function queuedCommandSources(
  entries: RecordValue[],
  sessionId: string,
  idMap?: readonly [string, string][],
): Map<string, string> {
  const sources = new Map<string, string>()
  const physical = new Set<string>()
  const duplicates = new Set<string>()
  for (const entry of entries) {
    if (typeof entry.uuid === 'string') {
      if (physical.has(entry.uuid)) duplicates.add(entry.uuid)
      physical.add(entry.uuid)
    }
    if (entry.type !== 'attachment') continue
    const identity = resolveNativeUserInput(entry)
    if (!identity) continue
    if (entry.sessionId !== sessionId) throw new Error('Invalid Claude queued command identity.')
    const { physicalUuid, sourceUuid } = identity
    if (!sourceUuid) continue
    if (sources.has(sourceUuid)) throw new Error('Duplicate Claude queued command source UUID.')
    sources.set(sourceUuid, physicalUuid)
  }
  if (!sources.size) return sources
  const targets = idMap && new Set(idMap.map(([, target]) => target))
  for (const [original] of idMap ?? []) physical.add(original)
  for (const [source, target] of sources) {
    if (physical.has(source) || duplicates.has(target) || (targets && !targets.has(target)))
      throw new Error('Ambiguous Claude queued command identity.')
  }
  return sources
}

function observePlanArtifact(
  artifact: ClaudeNativePlan,
  calls: Map<string, { name: string; input: unknown }>,
  entry: RecordValue,
): void {
  if (entry.type !== 'assistant' && entry.type !== 'user') return
  const content = assertObject(entry.message).content
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isObject(block)) continue
    if (
      entry.type === 'assistant' &&
      block.type === 'tool_use' &&
      typeof block.id === 'string' &&
      ['Write', 'Edit'].includes(String(block.name))
    ) {
      if (artifact.begin(String(block.name), block.id, block.input) && !calls.has(block.id))
        calls.set(block.id, { name: String(block.name), input: block.input })
    } else if (
      entry.type === 'user' &&
      block.type === 'tool_result' &&
      typeof block.tool_use_id === 'string'
    ) {
      const call = calls.get(block.tool_use_id)
      if (!call) continue
      if (block.is_error) artifact.reject(block.tool_use_id)
      else artifact.acknowledge(call.name, block.tool_use_id, call.input, entry.toolUseResult)
    }
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_IEND = Buffer.from('IEND')

function hasValidJpegFrame(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) return false
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) return false
    const marker = bytes[offset]!
    offset += 1
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 1 >= bytes.length) return false
    const segmentLength = bytes.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return false
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      if (segmentLength < 7) return false
      const height = bytes.readUInt16BE(offset + 3)
      const width = bytes.readUInt16BE(offset + 5)
      return width > 0 && height > 0
    }
    offset += segmentLength
  }
  return false
}

function isValidNativeSeedImageBlock(block: RecordValue): boolean {
  if (block.type !== 'image') return false
  let mediaType: unknown
  let data: unknown
  if (isObject(block.source)) {
    if (block.source.type !== 'base64') return false
    mediaType = block.source.media_type
    data = block.source.data
  } else if (block.source === undefined) {
    mediaType = block.mimeType
    data = block.data
  } else {
    return false
  }
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg' && mediaType !== 'image/webp')
    return false
  if (
    typeof data !== 'string' ||
    data.length < 16 ||
    data.length > MAX_BYTES ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)
  )
    return false
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_BYTES) return false
  if (mediaType === 'image/png') {
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false
    if (bytes.readUInt32BE(8) !== 13 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR')
      return false
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    return width > 0 && height > 0 && bytes.indexOf(PNG_IEND, 29) >= 33
  }
  if (mediaType === 'image/jpeg') {
    return hasValidJpegFrame(bytes)
  }
  if (bytes.length < 20) return false
  if (
    bytes.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
  )
    return false
  const riffSize = bytes.readUInt32LE(4)
  const chunkTag = bytes.subarray(12, 16).toString('ascii')
  return (
    riffSize >= 12 &&
    riffSize + 8 <= bytes.length + 1 &&
    (chunkTag === 'VP8 ' || chunkTag === 'VP8L' || chunkTag === 'VP8X')
  )
}

export async function executeClaudeNativeFork(
  input: NativeForkFileInput,
  host: ClaudeForkWorkerHost,
): Promise<ClaudeNativeForkResult> {
  const { forkSession, getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk')
  if (!UUID_PATTERN.test(input.nativeSessionId))
    throw new Error('Invalid Claude Native Session UUID.')
  const sourceCwd = input.action === 'fork' ? input.sourceCwd : input.cwd
  if (!sourceCwd || !isAbsolute(sourceCwd))
    throw new Error('Claude Fork requires an absolute source workspace.')
  const root = claudeRoot()
  // SDK asks its store for the exact sanitized project key, including its portable long-path hash.
  let projectDirectory: string | undefined
  let sessionExists: boolean | undefined
  let sourceStore:
    | {
        readonly projectKey: string
        readonly canonicalRoot: string
        readonly canonicalDirectory: string
        readonly directoryIdentity: BigIntStats
      }
    | undefined
  const load: SessionStore['load'] = async (key) => {
    if (key.subpath || !/^[a-z0-9-]+$/iu.test(key.projectKey) || !UUID_PATTERN.test(key.sessionId))
      throw new Error('Unsupported Native Session store key.')
    projectDirectory = join(root, key.projectKey)
    if (
      input.witness?.nativeStorageRoot &&
      (await realpath(root)) !== input.witness.nativeStorageRoot
    )
      throw new Error('The effective Claude native storage root changed.')
    if (
      input.witness?.nativePath &&
      join(await realpath(projectDirectory), `${key.sessionId}.jsonl`) !== input.witness.nativePath
    )
      throw new Error('The recorded Claude native Fork path changed.')
    const nativePath = join(projectDirectory, `${key.sessionId}.jsonl`)
    if (input.action === 'exists') {
      if (key.sessionId !== input.nativeSessionId)
        throw new Error('The SDK selected another native Session store.')
      try {
        const canonicalRoot = await realpath(root),
          canonicalProject = await realpath(projectDirectory),
          canonicalPath = await realpath(nativePath)
        if (
          !isInsideRoot(canonicalRoot, canonicalProject) ||
          !isInsideRoot(canonicalProject, canonicalPath) ||
          canonicalProject !== join(canonicalRoot, key.projectKey) ||
          canonicalPath !== join(canonicalProject, `${key.sessionId}.jsonl`)
        )
          throw new Error('Native transcript escaped its exact project store.')
        let before = await lstat(nativePath, { bigint: true })
        let expectedNlink = 1n
        if (before.isFile() && !before.isSymbolicLink() && before.nlink === 2n) {
          const verified = await verifyInterruptedClaudeForkStagingLink(
            canonicalPath,
            canonicalRoot,
          )
          if (verified) {
            before = verified
            expectedNlink = 2n
          }
        }
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== expectedNlink)
          throw new Error('Native transcript is linked or unsupported.')
        const handle = await open(nativePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const opened = await handle.stat({ bigint: true })
          const afterLstat = await lstat(nativePath, { bigint: true })
          if (
            !isStableIdentity(before, opened) ||
            opened.nlink !== expectedNlink ||
            !isStableIdentity(before, afterLstat) ||
            afterLstat.nlink !== expectedNlink ||
            (await realpath(nativePath)) !== canonicalPath ||
            (await realpath(root)) !== canonicalRoot ||
            (await realpath(projectDirectory)) !== canonicalProject
          )
            throw new Error('Native transcript identity changed during existence verification.')
          sessionExists = true
        } finally {
          await handle.close()
        }
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') sessionExists = false
        else throw error
      }
      // Let the pinned SDK select its exact project key through our store.
      // No transcript entries, custom title, or global index are loaded.
      return []
    }
    if (
      input.action === 'read-answer' &&
      ((input.storageRoot && (await realpath(root)) !== input.storageRoot) ||
        (input.path && (await realpath(nativePath)) !== input.path))
    )
      throw new Error('The confirmed Claude native answer storage identity changed.')
    if (
      input.action === 'inspect' &&
      input.lastDispatchedPhase === 'fork' &&
      input.source &&
      input.witness?.nativeProjectKey &&
      input.witness.nativeProjectDevice &&
      input.witness.nativeProjectInode &&
      input.witness.nativePath &&
      input.witness.nativeStorageRoot
    ) {
      const originalDirectory = await realpath(projectDirectory),
        directory = await lstat(originalDirectory, { bigint: true })
      if (
        key.projectKey !== input.witness.nativeProjectKey ||
        !directory.isDirectory() ||
        directory.dev === 0n ||
        directory.ino === 0n ||
        directory.dev.toString() !== input.witness.nativeProjectDevice ||
        directory.ino.toString() !== input.witness.nativeProjectInode
      )
        throw new Error('The original native Fork store directory identity changed.')
      const absent = async (): Promise<boolean> => {
        try {
          await lstat(nativePath)
          return false
        } catch (error) {
          if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') return true
          throw error
        }
      }
      if (await absent()) {
        if (!input.sourceCwd || !isAbsolute(input.sourceCwd))
          throw new Error('The original Claude Fork workspace is unavailable.')
        // The same provider algorithm checks this exact original source cut in
        // memory only. No native write, resume, directory scan or guessed ID.
        await executeClaudeNativeFork(
          {
            provider: 'claude',
            action: 'read',
            cwd: input.sourceCwd,
            nativeSessionId: input.source.nativeSessionId,
            nativeTurnId: input.source.nativeTurnId,
            source: input.source,
          },
          host,
        )
        const after = await lstat(originalDirectory, { bigint: true })
        if (
          (await realpath(root)) !== input.witness.nativeStorageRoot ||
          (await realpath(projectDirectory)) !== originalDirectory ||
          after.dev !== directory.dev ||
          after.ino !== directory.ino ||
          !(await absent())
        )
          throw new Error('The exact native Fork key changed during absence verification.')
        throw Object.assign(
          new Error(
            'The recorded file Fork candidate is absent from its verified original SDK store; the original native source cut is still available.',
          ),
          { code: 'native_file_fork_candidate_missing' },
        )
      }
    }
    const loaded = await readTranscriptRecords(nativePath, root, undefined, MAX_RECORDS, false, {
      allowInterruptedStagingRead: true,
      allowInterruptedStagingRecovery: input.action === 'prepare',
      expectedCanonicalRoot:
        input.witness?.nativeStorageRoot ??
        (input.action === 'read-answer' ? input.storageRoot : undefined),
      expectedCanonicalPath:
        input.witness?.nativePath ?? (input.action === 'read-answer' ? input.path : undefined),
      expectedRootMismatchMessage:
        input.action === 'read-answer'
          ? 'The confirmed Claude native answer storage identity changed.'
          : 'The effective Claude native storage root changed.',
      expectedPathMismatchMessage:
        input.action === 'read-answer'
          ? 'The confirmed Claude native answer storage identity changed.'
          : 'The recorded Claude native Fork path changed.',
    })
    const canonicalDirectory = dirname(loaded.canonicalPath)
    const directoryIdentity = await lstat(canonicalDirectory, { bigint: true })
    if (
      !directoryIdentity.isDirectory() ||
      directoryIdentity.isSymbolicLink() ||
      canonicalDirectory !== join(loaded.canonicalRoot, key.projectKey) ||
      (await realpath(projectDirectory)) !== canonicalDirectory
    )
      throw new Error('The native Fork project store is not an ordinary directory.')
    sourceStore = {
      projectKey: key.projectKey,
      canonicalRoot: loaded.canonicalRoot,
      canonicalDirectory,
      directoryIdentity,
    }
    return loaded.entries.map((entry) => decodeClaudeEntry(entry, input.nativeSessionId))
  }
  let sourceEntries: RecordValue[] = []
  const reading: SessionStore = {
    load: async (key) => {
      const value = await load(key)
      sourceEntries = value ?? []
      return value
    },
    append: async () => {
      throw new Error('Read-only Native store.')
    },
  }
  // Use the SDK's own chain selection; system messages keep compact boundaries intact.
  const selectedMessages = await getSessionMessages(input.nativeSessionId, {
    dir: sourceCwd,
    includeSystemMessages: true,
    sessionStore: reading,
  })
  if (input.action === 'exists') {
    if (sessionExists === undefined)
      throw new Error('The SDK did not identify the exact native Session store.')
    return { nativeSessionId: input.nativeSessionId, exists: sessionExists }
  }
  if (!sourceStore || !projectDirectory)
    throw new Error('The SDK did not identify the exact native Session store.')
  const raw = await readTranscriptRecords(
    join(projectDirectory, `${input.nativeSessionId}.jsonl`),
    root,
    undefined,
    MAX_RECORDS,
    false,
    {
      allowInterruptedStagingRead: true,
      allowInterruptedStagingRecovery: false,
      expectedCanonicalRoot: sourceStore.canonicalRoot,
      expectedCanonicalPath: join(sourceStore.canonicalDirectory, `${input.nativeSessionId}.jsonl`),
      expectedRootMismatchMessage:
        input.action === 'read-answer'
          ? 'The confirmed Claude native answer storage identity changed.'
          : 'The effective Claude native storage root changed.',
      expectedPathMismatchMessage:
        input.action === 'read-answer'
          ? 'The confirmed Claude native answer storage identity changed.'
          : 'The recorded Claude native Fork path changed.',
    },
  )
  const verifiedDirectory = await lstat(sourceStore.canonicalDirectory, { bigint: true })
  if (
    !verifiedDirectory.isDirectory() ||
    verifiedDirectory.isSymbolicLink() ||
    verifiedDirectory.dev !== sourceStore.directoryIdentity.dev ||
    verifiedDirectory.ino !== sourceStore.directoryIdentity.ino ||
    (await realpath(projectDirectory)) !== sourceStore.canonicalDirectory
  )
    throw new Error('Native transcript changed between source reads.')
  if (canonicalHash(raw.entries) !== canonicalHash(sourceEntries))
    throw new Error('Native transcript changed between source reads.')
  if (input.action === 'verify-seed') {
    const expected = new Map(input.expectedSeed!.map((entry) => [entry.id, entry]))
    const rawSeedIds = new Set<string>()
    for (const entry of raw.entries) {
      if (input.rejectAdditionalWork && isQueuedCommandInputAttachment(entry))
        throw new Error('Additional native user work prevents an initialization-only confirmation.')
      const id = entry.uuid
      if (typeof id !== 'string' || !expected.has(id)) continue
      if (rawSeedIds.has(id))
        throw new Error('Native seed readback contained duplicate or foreign identities.')
      rawSeedIds.add(id)
    }
    const seen = new Set<string>()
    for (const message of selectedMessages) {
      const receipt = expected.get(message.uuid)
      if (!receipt) {
        if (input.rejectAdditionalWork && message.type === 'user')
          throw new Error(
            'Additional native user work prevents an initialization-only confirmation.',
          )
        if (input.rejectAdditionalWork && message.type === 'assistant') {
          const value = assertObject(message.message).content
          if (
            !Array.isArray(value) ||
            value.some(
              (block) =>
                !isObject(block) ||
                block.type !== 'text' ||
                block.text !== 'No response requested.',
            )
          )
            throw new Error(
              'Additional native assistant work prevents an initialization-only confirmation.',
            )
        }
        continue
      }
      if (
        seen.has(message.uuid) ||
        message.session_id !== input.nativeSessionId ||
        message.type !== 'user'
      )
        throw new Error('Native seed readback contained duplicate or foreign identities.')
      const value = assertObject(message.message).content
      const content =
        typeof value === 'string'
          ? value
          : Array.isArray(value)
            ? value
                .filter((block) => isObject(block) && block.type === 'text')
                .map((block) => block.text)
                .filter((text): text is string => typeof text === 'string')
                .join('')
            : ''
      if (createHash('sha256').update(content).digest('hex') !== receipt.hash)
        throw new Error('Native seed readback did not preserve the complete original content.')
      const blocks = Array.isArray(value) ? value : []
      const images = blocks.filter((block) => isObject(block) && block.type === 'image')
      if (
        images.length !== receipt.images ||
        images.some((block) => !isValidNativeSeedImageBlock(block)) ||
        blocks.some((block) => !isObject(block) || !['text', 'image'].includes(String(block.type)))
      )
        throw new Error('Native seed image blocks do not match the complete manifest.')
      seen.add(message.uuid)
    }
    if (seen.size !== expected.size)
      throw new Error('Claude Code did not persist every full rebuild chunk.')
    return { nativeSessionId: input.nativeSessionId, seedVerified: true }
  }
  if (input.action === 'inspect') {
    const witness = input.witness
    if (!witness || witness.nativeSessionId !== input.nativeSessionId || !witness.idMap.length)
      throw new Error('Native Fork witness is missing.')
    const forkRecords = sourceEntries.filter((entry) => Boolean(entry.forkedFrom))
    const actualMap = forkRecords.map((entry): [string, string] => {
      const lineage = assertObject(entry.forkedFrom)
      if (
        lineage.sessionId !== witness.sourceNativeSessionId ||
        typeof lineage.messageUuid !== 'string' ||
        typeof entry.uuid !== 'string'
      )
        throw new Error('Native Fork lineage mismatch.')
      return [lineage.messageUuid, entry.uuid]
    })
    if (JSON.stringify(actualMap) !== JSON.stringify(witness.idMap))
      throw new Error('Native Fork UUID map mismatch.')
    const last = sourceEntries.findIndex((entry) => entry.uuid === witness.idMap.at(-1)?.[1])
    const end = witness.candidatePrefixRecords
    if (!end || end > sourceEntries.length || end <= last)
      throw new Error('Native Fork prefix record boundary is missing.')
    for (const entry of sourceEntries.slice(end)) {
      const type = entry.type
      const harmlessMetadata = ['custom-title', 'ai-title', 'tag', 'atis-latch', 'mode'].includes(
        String(type),
      )
      const hookSystem =
        type === 'system' &&
        ['hook_started', 'hook_response', 'hook_progress'].includes(String(entry.subtype)) &&
        !entry.compactMetadata
      const hookProgress =
        type === 'progress' && isObject(entry.data) && entry.data.type === 'hook_progress'
      const hookAttachment =
        type === 'attachment' &&
        isObject(entry.attachment) &&
        ['hook_success', 'hook_additional_context', 'hook_stderr', 'hook_blocking_error'].includes(
          String(entry.attachment.type),
        )
      // Empty-input resume can re-append bookkeeping after the frozen cutoff.
      const costState = type === 'cost-state' && isClaudeCostState(entry, input.nativeSessionId)
      if (
        (entry.sessionId !== undefined && entry.sessionId !== input.nativeSessionId) ||
        entry.compactMetadata !== undefined ||
        (!harmlessMetadata &&
          !hookSystem &&
          !hookProgress &&
          !hookAttachment &&
          !costState &&
          !isClaudeResumeMetadata(entry, input.nativeSessionId))
      )
        throw new Error(UNSUPPORTED_FORK_CONTEXT)
    }
    const frozen = sourceEntries.slice(0, end)
    const queued = queuedCommandSources(frozen, input.nativeSessionId, actualMap)
    const queuedCommandSourceMap = [...queued]
    if (
      (queued.size > 0 &&
        sourceEntries
          .slice(end)
          .some((entry) => typeof entry.uuid === 'string' && queued.has(entry.uuid))) ||
      JSON.stringify(queuedCommandSourceMap) !==
        JSON.stringify(witness.queuedCommandSourceMap ?? [])
    )
      throw new Error('Native Fork queued command map mismatch.')
    const prefix = normalizeClaudeForkEntries(frozen, input.nativeSessionId, actualMap)
    const prefixHash = canonicalHash(prefix)
    if (prefixHash !== witness.candidatePrefixHash || prefixHash !== witness.sourcePrefixHash)
      throw new Error('Native Fork prefix changed or is incomplete.')
    const initializedVerified =
      Boolean(witness.initializedAt) &&
      raw.rawHash === witness.initializedPrefixHash &&
      raw.rawBytes === witness.initializedPrefixBytes &&
      raw.rawRecords === witness.initializedPrefixRecords
    return {
      initializedVerified,
      nativeSessionId: input.nativeSessionId,
      nativeCutId: witness.sourceCutId,
      prefixHash,
      prefixBytes: Buffer.byteLength(JSON.stringify(prefix)),
      prefixRecords: prefix.length,
      idMap: actualMap,
      ...(queuedCommandSourceMap.length ? { queuedCommandSourceMap } : {}),
      rawHash: raw.rawHash,
      rawBytes: raw.rawBytes,
      rawRecords: raw.rawRecords,
      nativeStorageRoot: raw.canonicalRoot,
      nativePath: raw.canonicalPath,
    }
  }
  // The public current-chain projection can omit older messages after compaction.
  // Exact historical turns are selected from bounded native records; the SDK below
  // still owns the actual native prefix/compaction selection and UUID remapping.
  const main = sourceEntries.filter(
    (entry) =>
      ['user', 'assistant', 'system', 'attachment'].includes(String(entry.type)) &&
      !entry.isSidechain,
  )
  const aliases = queuedCommandSources(sourceEntries, input.nativeSessionId)
  const physicalId = (id: string) => aliases.get(id) ?? id
  const findInput = (id: string) => {
    const physical = physicalId(id)
    const index = main.findIndex((entry) => entry.uuid === physical)
    if (index < 0 || !resolveNativeUserInput(main[index]!)) return -1
    if (main.some((entry, position) => position !== index && entry.uuid === physical))
      throw new Error('The Claude native input has duplicate identities.')
    return index
  }
  const start = input.nativeTurnId ? findInput(input.nativeTurnId) : -1
  if (start < 0) throw new Error('The complete Claude turn source is missing.')
  let next = main.length
  if (input.source) {
    // A prepared boundary freezes every input through the exact cut, even on legacy receipts.
    const cut = main.findIndex((entry) => entry.uuid === input.source!.nativeCutId)
    if (cut < start || physicalId(input.source.nativeTurnId) !== main[start]!.uuid)
      throw new Error('The prepared Claude Run cutoff is unavailable.')
    next = cut + 1
  }
  const expected = (
    input.source?.nativeInputIds ??
    input.nativeInputIds ??
    (input.source ? undefined : [input.nativeTurnId!])
  )?.map(physicalId)
  const matchedPhysicalIds = new Set<string>()
  for (let index = start; index < next; index++) {
    const entry = main[index]!
    const identity = resolveNativeUserInput(entry)
    if (!identity) continue
    const { physicalUuid } = identity
    if (!input.source && expected && !expected.includes(physicalUuid)) {
      next = index
      break
    }
    if (
      matchedPhysicalIds.has(physicalUuid) ||
      matchedPhysicalIds.size >= 64 ||
      (expected && physicalUuid !== expected[matchedPhysicalIds.size])
    )
      throw new Error('The Claude Run native input chain is duplicated or out of order.')
    matchedPhysicalIds.add(physicalUuid)
  }
  if (!matchedPhysicalIds.size || (expected && matchedPhysicalIds.size !== expected.length))
    throw new Error('A consumed Claude Run input is missing from its exact native chain.')
  const selected = main.slice(start + 1, next)
  // Require ancestry to the exact root input for both natural output and metadata.
  const chain = new Map(
    main
      .slice(start, next)
      .flatMap((entry) => (typeof entry.uuid === 'string' ? [[entry.uuid, entry] as const] : [])),
  )
  const ancestry = new Map<string, boolean>(Array.from(matchedPhysicalIds, (id) => [id, true]))
  const belongsToRoot = (entry: RecordValue): boolean => {
    const visited = new Set<string>()
    let cursor: RecordValue | undefined = entry
    let belongs = false
    while (cursor) {
      if (typeof cursor.uuid !== 'string' || visited.has(cursor.uuid)) break
      const known = ancestry.get(cursor.uuid)
      if (known !== undefined) {
        belongs = known
        break
      }
      visited.add(cursor.uuid)
      cursor = typeof cursor.parentUuid === 'string' ? chain.get(cursor.parentUuid) : undefined
    }
    for (const id of visited) ancestry.set(id, belongs)
    return belongs
  }
  const rootEntry = main[start]!
  if (input.terminalPlanRetention) {
    const intent = input.terminalPlanRetention
    if (
      rootEntry.promptId !== intent.promptId ||
      intent.inputFingerprint !== claudePlanInputFingerprint(intent.toolName, {})
    )
      throw new Error('The terminal retention intent has another prompt or input.')
    // This proof depends only on the exact current root, never ancestral plan text.
    const identities = new Set<string>()
    for (const entry of main.slice(start, next)) {
      if (typeof entry.uuid !== 'string' || identities.has(entry.uuid))
        throw new Error('The terminal retention root has missing or duplicate identities.')
      identities.add(entry.uuid)
    }
    const rawStart = sourceEntries.indexOf(rootEntry)
    const rawEnd = next < main.length ? sourceEntries.indexOf(main[next]!) : sourceEntries.length
    // Sidechain operations cannot authenticate a root intent or hide a conflicting plan write.
    // Skip API request snapshots (`api-request-blob`), which replay earlier operations.
    for (let index = rawStart + 1; index < rawEnd; index++) {
      const entry = sourceEntries[index]!
      if (
        entry.type === 'api-request-blob' ||
        !isObject(entry.message) ||
        !Array.isArray(entry.message.content)
      )
        continue
      for (const block of entry.message.content) {
        if (!isObject(block)) continue
        if (block.type === 'tool_use' && ['Write', 'Edit'].includes(String(block.name)))
          throw new Error('A current-root operation conflicts with unchanged plan retention.')
        const retentionOperation =
          (block.type === 'tool_use' &&
            (block.id === intent.id || String(block.name).endsWith('__retain_current_plan'))) ||
          (block.type === 'tool_result' && block.tool_use_id === intent.id)
        if (
          retentionOperation &&
          (entry.isSidechain ||
            entry.agentId ||
            entry.parent_tool_use_id ||
            entry.sessionId !== input.nativeSessionId ||
            !belongsToRoot(entry))
        )
          throw new Error('A retention operation is not from the authenticated root actor.')
      }
    }
    let uses = 0,
      results = 0
    for (const entry of selected) {
      if (entry.isCompactSummary) throw new Error('The terminal retention root is compacted.')
      if (!belongsToRoot(entry) || entry.sessionId !== input.nativeSessionId)
        throw new Error('The terminal retention root ancestry is incomplete.')
      if (entry.type !== 'assistant' && entry.type !== 'user') continue
      const content = assertObject(entry.message).content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (!isObject(block)) throw new Error('The terminal retention content is incomplete.')
        if (entry.type === 'assistant' && block.type === 'tool_use') {
          if (['Write', 'Edit', 'ExitPlanMode', 'AskUserQuestion'].includes(String(block.name)))
            throw new Error('A current-root operation conflicts with unchanged plan retention.')
          if (block.id === intent.id || String(block.name).endsWith('__retain_current_plan')) {
            uses++
            if (
              block.id !== intent.id ||
              block.name !== intent.toolName ||
              !isObject(block.input) ||
              Object.keys(block.input).length !== 0 ||
              claudePlanInputFingerprint(block.name, block.input) !== intent.inputFingerprint
            )
              throw new Error('The terminal retention operation differs from its host intent.')
          }
        } else if (
          entry.type === 'user' &&
          block.type === 'tool_result' &&
          block.tool_use_id === intent.id
        ) {
          if (
            uses !== 1 ||
            block.is_error === true ||
            (block.is_error !== undefined && block.is_error !== false)
          )
            throw new Error('The terminal retention result is unsuccessful or out of order.')
          results++
        }
      }
    }
    if (uses !== 1 || results !== 1)
      throw new Error('The terminal retention operation or result is missing or duplicated.')
    return {
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId!,
      terminalPlanRetention: intent,
      nativeStorageRoot: raw.canonicalRoot,
      nativePath: raw.canonicalPath,
    }
  }
  const sourceWorkingBytes =
    (raw.rawBytes - raw.imageBytes) * 4 + raw.imageBytes * 2 + raw.rawRecords * 512
  const checkpointWorkingBytes = input.planCheckpoint
    ? claudePlanCheckpointWorkingBytes(input.planCheckpoint)
    : 0
  let checkpointIndexBytes = 0
  const reservePlan = (bytes: number): void => {
    if (
      !Number.isSafeInteger(checkpointWorkingBytes) ||
      sourceWorkingBytes + checkpointWorkingBytes + checkpointIndexBytes + bytes >
        NATIVE_OWNER_WORKING_BYTES
    )
      throw new Error(
        'The native plan exceeds its available reconstruction working memory. Its source is preserved.',
      )
  }
  const planRead = input.action === 'read-answer' && input.includePlan !== false
  const ancestors: RecordValue[] = []
  if (planRead) {
    const indexed = new Map<string, { entry: RecordValue; index: number }>()
    for (let index = 0; index < next; index++) {
      const entry = main[index]!
      if (typeof entry.uuid !== 'string') continue
      if (indexed.has(entry.uuid)) throw new Error('The native ancestry has duplicate identities.')
      indexed.set(entry.uuid, { entry, index })
    }
    let cursor = { entry: rootEntry, index: start }
    while (typeof cursor.entry.parentUuid === 'string') {
      const parent = indexed.get(cursor.entry.parentUuid)
      if (!parent) break
      if (parent.index >= cursor.index || parent.entry.sessionId !== input.nativeSessionId)
        throw new Error('The native plan ancestry is ambiguous or incomplete.')
      ancestors.push(parent.entry)
      cursor = parent
    }
  }
  ancestors.reverse()
  const nativeBinding = (entry: RecordValue): ClaudePlanBinding | undefined => {
    if (entry.type !== 'attachment' || !isObject(entry.attachment)) return undefined
    const attachment = entry.attachment
    if (attachment.type !== 'plan_mode' || attachment.isSubAgent !== false) return undefined
    if (
      entry.sessionId !== input.nativeSessionId ||
      typeof rootEntry.promptId !== 'string' ||
      !UUID_PATTERN.test(rootEntry.promptId) ||
      typeof attachment.planFilePath !== 'string' ||
      !isAbsolute(attachment.planFilePath) ||
      attachment.planFilePath.length > 4096 ||
      Buffer.byteLength(JSON.stringify(attachment)) > 256 * 1024
    )
      throw new Error('The native plan attachment is incomplete or oversized.')
    return { promptId: rootEntry.promptId, path: attachment.planFilePath }
  }
  let checkpointBase: string | undefined
  let checkpointBinding: ClaudePlanBinding | undefined
  if (input.planCheckpoint) {
    const checkpoint = input.planCheckpoint,
      sourceIndex = findInput(checkpoint.sourceNativeTurnId),
      ancestorIds = new Set(ancestors.map((entry) => entry.uuid)),
      positions = new Map(main.map((entry, index) => [entry, index]))
    if (
      checkpoint.nativeSessionId !== input.nativeSessionId ||
      checkpoint.targetNativeTurnId !== input.nativeTurnId ||
      sourceIndex < 0 ||
      sourceIndex >= start ||
      !ancestorIds.has(main[sourceIndex]!.uuid) ||
      main[sourceIndex]!.agentId ||
      main[sourceIndex]!.parent_tool_use_id
    )
      throw new Error('The published plan checkpoint belongs to another native root.')
    const interval = main.slice(sourceIndex + 1, start)
    if (interval.some(resolveNativeUserInput))
      throw new Error('The published plan checkpoint has intervening native input.')
    const uses = interval.flatMap((entry) => {
      const content = isObject(entry.message) ? entry.message.content : undefined
      return entry.type === 'assistant' && Array.isArray(content)
        ? content
            .filter(
              (block) =>
                isObject(block) &&
                block.type === 'tool_use' &&
                block.id === checkpoint.sourceNativeId,
            )
            .map((block) => ({ entry, block: assertObject(block) }))
        : []
    })
    const receipts = interval.flatMap((entry) => {
      const content = isObject(entry.message) ? entry.message.content : undefined
      return entry.type === 'user' && Array.isArray(content)
        ? content
            .filter(
              (block) =>
                isObject(block) &&
                block.type === 'tool_result' &&
                block.tool_use_id === checkpoint.sourceNativeId,
            )
            .map((block) => ({ entry, block: assertObject(block) }))
        : []
    })
    const use = uses[0],
      receipt = receipts[0]
    // Current Claude may write the tool result beside the main message chain while
    // still linking it to the exact authenticated Write/Edit operation.
    const receiptAnchored =
      receipt !== undefined &&
      use !== undefined &&
      (ancestorIds.has(receipt.entry.uuid) || receipt.entry.parentUuid === use.entry.uuid)
    if (
      uses.length !== 1 ||
      receipts.length !== 1 ||
      !use ||
      !receipt ||
      !ancestorIds.has(use.entry.uuid) ||
      !receiptAnchored ||
      use.entry.sessionId !== input.nativeSessionId ||
      receipt.entry.sessionId !== input.nativeSessionId ||
      use.entry.agentId ||
      receipt.entry.agentId ||
      use.entry.parent_tool_use_id ||
      receipt.entry.parent_tool_use_id ||
      !['Write', 'Edit'].includes(String(use.block.name)) ||
      receipt.block.is_error === true ||
      (receipt.block.is_error !== undefined && receipt.block.is_error !== false)
    )
      throw new Error('The published plan checkpoint has no unique successful native operation.')
    const useIndex = positions.get(use.entry)!,
      receiptIndex = positions.get(receipt.entry)!
    if (receiptIndex <= useIndex)
      throw new Error('The published plan checkpoint acknowledgement precedes its operation.')
    for (const entry of ancestors) {
      if (positions.get(entry)! > useIndex) break
      const binding = nativeBinding(entry)
      if (binding) checkpointBinding = binding
    }
    const operation = assertObject(use.block.input),
      acknowledgement = assertObject(receipt.entry.toolUseResult)
    if (
      !checkpointBinding ||
      operation.file_path !== checkpointBinding.path ||
      acknowledgement.filePath !== checkpointBinding.path ||
      acknowledgement.userModified !== false ||
      (use.block.name === 'Write'
        ? typeof operation.content !== 'string' || acknowledgement.content !== operation.content
        : typeof operation.old_string !== 'string' ||
          !operation.old_string ||
          typeof operation.new_string !== 'string' ||
          acknowledgement.oldString !== operation.old_string ||
          acknowledgement.newString !== operation.new_string ||
          typeof acknowledgement.replaceAll !== 'boolean' ||
          acknowledgement.replaceAll !== (operation.replace_all ?? false))
    )
      throw new Error('The published plan checkpoint operation does not match its native receipt.')
    for (const entry of ancestors) {
      if (positions.get(entry)! <= useIndex) continue
      const binding = nativeBinding(entry)
      if (binding && binding.path !== checkpointBinding.path)
        throw new Error('The native plan attachment changed after its published checkpoint.')
    }
    // The checkpoint authenticates only the prefix through its exact operation.
    // Inspect the raw interval too: a sibling/child write cannot be hidden by the selected ancestry.
    const rawUseIndex = sourceEntries.indexOf(use.entry),
      rawReceiptIndex = sourceEntries.indexOf(receipt.entry),
      rawTargetIndex = sourceEntries.indexOf(rootEntry),
      rawEnd = next < main.length ? sourceEntries.indexOf(main[next]!) : sourceEntries.length,
      document = checkpoint.basis.document,
      baseWorkingBytes = 4096 + document.bytes * 4 + document.chars * 2
    const acknowledgementContent = assertObject(receipt.entry.message).content
    if (
      !Array.isArray(acknowledgementContent) ||
      acknowledgementContent.filter((block) => isObject(block) && block.type === 'tool_result')
        .length !== 1
    )
      throw new Error('The published checkpoint acknowledgement is ambiguous.')
    const priorOperations = new Set<string>(),
      targetOperations = new Set<string>()
    for (let index = 0; index < rawEnd; index++) {
      const entry = sourceEntries[index]!,
        content = isObject(entry.message) ? entry.message.content : undefined
      // Current Claude snapshots the API request beside the transcript. Its message
      // blocks repeat earlier operations; only native transcript events own work.
      if (entry.type === 'api-request-blob' || !Array.isArray(content)) continue
      for (const value of content) {
        const block = assertObject(value)
        if (
          block.type === 'tool_use' &&
          ['Write', 'Edit'].includes(String(block.name)) &&
          assertObject(block.input).file_path === checkpointBinding.path
        ) {
          if (typeof block.id !== 'string') throw new Error('Invalid checkpoint plan operation.')
          const operations = index < rawTargetIndex ? priorOperations : targetOperations
          if (!operations.has(block.id)) {
            checkpointIndexBytes += 128 + block.id.length * 2
            reservePlan(baseWorkingBytes)
            operations.add(block.id)
          }
          if (
            index < rawTargetIndex &&
            (index > rawUseIndex ||
              (index === rawUseIndex && block.id !== checkpoint.sourceNativeId) ||
              (block.id === checkpoint.sourceNativeId && entry !== use.entry))
          )
            throw new Error('A later or conflicting native plan write invalidates the checkpoint.')
          if (
            index >= rawTargetIndex &&
            (entry.type !== 'assistant' ||
              entry.isSidechain ||
              entry.agentId ||
              entry.parent_tool_use_id ||
              entry.isCompactSummary ||
              entry.sessionId !== input.nativeSessionId ||
              !belongsToRoot(entry))
          )
            throw new Error('An unowned target plan write invalidates the checkpoint.')
        }
        if (
          block.type === 'tool_result' &&
          index > rawReceiptIndex &&
          ((typeof block.tool_use_id === 'string' &&
            (priorOperations.has(block.tool_use_id) || targetOperations.has(block.tool_use_id))) ||
            (isObject(entry.toolUseResult) &&
              entry.toolUseResult.filePath === checkpointBinding.path))
        ) {
          if (typeof block.tool_use_id !== 'string' || !block.tool_use_id)
            throw new Error('A native plan acknowledgement has no checkpoint operation identity.')
          if (index < rawTargetIndex)
            throw new Error('A later native plan acknowledgement invalidates the checkpoint.')
          if (
            !targetOperations.has(block.tool_use_id) ||
            entry.type !== 'user' ||
            entry.isSidechain ||
            entry.agentId ||
            entry.parent_tool_use_id ||
            entry.isCompactSummary ||
            entry.sessionId !== input.nativeSessionId ||
            !belongsToRoot(entry)
          )
            throw new Error('An unowned target plan acknowledgement invalidates the checkpoint.')
        }
      }
    }
    reservePlan(baseWorkingBytes)
    const reply = await host.requestPlanCheckpointReply()
    const body = claudePlanCheckpointReplySchema.safeParse(reply)
    if (
      !body.success ||
      body.data.text.length !== document.chars ||
      Buffer.byteLength(body.data.text) !== document.bytes ||
      createHash('sha256').update(body.data.text).digest('hex') !== document.sha256
    )
      throw new Error('The published plan checkpoint body is not authenticated.')
    checkpointBase = body.data.text
  }
  let inherited: ClaudeNativePlan | undefined
  let inheritedCalls = new Map<string, { name: string; input: unknown }>()
  for (const entry of input.planCheckpoint ? [] : ancestors) {
    if (entry.isCompactSummary) continue
    const binding = nativeBinding(entry)
    if (binding && (!inherited || binding.path !== inherited.binding.path)) {
      inherited = new ClaudeNativePlan(binding, reservePlan)
      inheritedCalls = new Map()
    } else if (inherited && resolveNativeUserInput(entry)) {
      inherited.finish()
      inherited = new ClaudeNativePlan(inherited.binding, reservePlan, inherited.completeText)
      inheritedCalls = new Map()
    }
    if (inherited) observePlanArtifact(inherited, inheritedCalls, entry)
  }
  inherited?.finish()
  let currentBinding: ClaudePlanBinding | undefined
  for (const entry of planRead ? selected : []) {
    if (!belongsToRoot(entry) || entry.isCompactSummary) continue
    const binding = nativeBinding(entry)
    if (!binding) continue
    if (currentBinding && currentBinding.path !== binding.path)
      throw new Error('The native root has conflicting plan attachments.')
    currentBinding = binding
  }
  const planBinding = currentBinding ?? checkpointBinding ?? inherited?.binding
  if (checkpointBinding && planBinding?.path !== checkpointBinding.path)
    throw new Error('The current native plan path differs from its published checkpoint.')
  const base =
    checkpointBase ??
    (planBinding?.path === inherited?.binding.path ? inherited?.completeText : undefined)
  const artifact = planBinding ? new ClaudeNativePlan(planBinding, reservePlan, base) : undefined
  const operations = new Map<string, { name: string; input: unknown }>()
  let hookLocated = false
  let retainedId: string | undefined
  if (input.planHook) {
    let matches = 0
    for (const entry of selected) {
      if (
        !belongsToRoot(entry) ||
        entry.sessionId !== input.nativeSessionId ||
        entry.type !== 'assistant' ||
        entry.isCompactSummary
      )
        continue
      const content = assertObject(entry.message).content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (!isObject(block) || block.type !== 'tool_use' || block.id !== input.planHook.id)
          continue
        matches++
        if (
          claudePlanInputFingerprint(String(block.name), block.input) !==
          input.planHook.inputFingerprint
        )
          throw new Error('The live native plan Hook differs from its recorded operation.')
      }
    }
    if (matches !== 1)
      throw Object.assign(
        new Error('The exact live native plan operation is not available in the root history.'),
        {
          code: matches === 0 ? 'CLAUDE_PLAN_OPERATION_MISSING' : 'CLAUDE_PLAN_OPERATION_DUPLICATE',
        },
      )
  }
  const submission = input.terminalPlanSubmission
  let submissionLocated = false
  if (submission) {
    if (
      !artifact ||
      submission.promptId !== rootEntry.promptId ||
      artifact.binding.promptId !== submission.promptId
    )
      throw new Error('The terminal plan submission has no matching authenticated prompt binding.')
    let matches = 0
    for (const entry of selected) {
      if (
        !belongsToRoot(entry) ||
        entry.sessionId !== input.nativeSessionId ||
        entry.type !== 'assistant' ||
        entry.isCompactSummary
      )
        continue
      const content = assertObject(entry.message).content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (!isObject(block) || block.type !== 'tool_use' || block.id !== submission.id) continue
        matches++
        if (
          block.name !== 'ExitPlanMode' ||
          claudePlanSubmissionFingerprint(block.input) !== submission.inputFingerprint
        )
          throw new Error('The terminal plan submission differs from its permission intent.')
      }
    }
    if (matches !== 1)
      throw new Error('The terminal plan submission identity is missing or duplicated.')
  }
  using answerItems = new ClaudeAnswerAssembler(input.nativeTurnId ?? input.nativeSessionId)
  for (const entry of selected) {
    if (
      !belongsToRoot(entry) ||
      entry.isCompactSummary ||
      entry.sessionId !== input.nativeSessionId
    )
      continue
    if (entry.type !== 'assistant' && entry.type !== 'user') continue
    const messageValue = assertObject(entry.message),
      content = messageValue.content
    if (!Array.isArray(content)) continue
    if (entry.type === 'user') {
      for (const block of content) {
        if (
          !isObject(block) ||
          block.type !== 'tool_result' ||
          typeof block.tool_use_id !== 'string'
        )
          continue
        const operation = operations.get(block.tool_use_id)
        if (!operation || !artifact || hookLocated) continue
        if (block.is_error) artifact.reject(block.tool_use_id)
        else
          artifact.acknowledge(
            operation.name,
            block.tool_use_id,
            operation.input,
            entry.toolUseResult,
          )
      }
      continue
    }
    if (typeof messageValue.id !== 'string') throw new Error('Incomplete native answer.')
    let text = '',
      textBlocks = 0
    for (const block of content) {
      if (!isObject(block)) throw new Error('Claude native content is incomplete.')
      if (block.type === 'text') {
        if (typeof block.text !== 'string') throw new Error('Claude native text is incomplete.')
        text += block.text
        textBlocks++
      } else if (
        submissionLocated &&
        block.type === 'tool_use' &&
        block.name === 'AskUserQuestion'
      ) {
        throw new Error('A native clarification prevents terminal plan submission.')
      } else if (submission && block.type === 'tool_use' && block.name === 'ExitPlanMode') {
        if (!artifact || submissionLocated || block.id !== submission.id)
          throw new Error('Another native submission invalidates the terminal plan intent.')
        artifact.finish()
        if (artifact.unavailable || artifact.hasPendingOperations || !artifact.completeText)
          throw new Error('The terminal plan has incomplete or failed native operations.')
        const intent = assertObject(block.input)
        if (
          (intent.planFilePath !== undefined && intent.planFilePath !== artifact.binding.path) ||
          (intent.plan !== undefined && intent.plan !== artifact.completeText)
        )
          throw new Error(
            'The submitted native plan body or path differs from its authenticated source.',
          )
        artifact.noteSubmission(submission.id, block.input)
        retainedId = submission.id
        submissionLocated = true
      } else if (
        submissionLocated &&
        artifact &&
        block.type === 'tool_use' &&
        ['Write', 'Edit'].includes(String(block.name)) &&
        assertObject(block.input).file_path === artifact.binding.path
      ) {
        throw new Error('A later native plan operation invalidates the terminal submission.')
      } else if (input.planHook && block.type === 'tool_use' && block.id === input.planHook.id) {
        hookLocated = true
      } else if (
        artifact &&
        !hookLocated &&
        block.type === 'tool_use' &&
        block.name === 'ExitPlanMode' &&
        typeof block.id === 'string'
      ) {
        artifact.noteSubmission(block.id, block.input)
        retainedId = block.id
      } else if (
        artifact &&
        !hookLocated &&
        block.type === 'tool_use' &&
        typeof block.id === 'string' &&
        ['Write', 'Edit'].includes(String(block.name)) &&
        artifact.begin(String(block.name), block.id, block.input)
      ) {
        const operation = { name: String(block.name), input: block.input }
        const previous = operations.get(block.id)
        if (!previous) operations.set(block.id, operation)
      }
    }
    if (typeof entry.uuid !== 'string') throw new Error('Incomplete native answer identity.')
    answerItems.frame(messageValue.id, entry.uuid, textBlocks ? text : undefined, textBlocks)
  }
  if (!input.planHook) artifact?.finish()
  const plan = artifact?.plan
  const retainedPlan = retainedId ? artifact?.retained(retainedId) : undefined
  answerItems.finalize()
  const answer = answerItems.text
  if (input.action === 'read-answer') {
    if (submission) {
      if (!submissionLocated || artifact?.unavailable || (!plan && !retainedPlan))
        throw new Error('The terminal native plan proof is incomplete.')
      return {
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId!,
        ...(plan ? { plan } : retainedPlan ? { retainedPlan } : {}),
        ...(planBinding ? { planBinding } : {}),
        terminalPlanSubmission: submission,
        nativeStorageRoot: raw.canonicalRoot,
        nativePath: raw.canonicalPath,
      }
    }
    if (input.planHook)
      return {
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId!,
        ...(planBinding ? { planBinding } : {}),
        ...(artifact ? { planState: artifact.snapshot() } : {}),
        nativeStorageRoot: raw.canonicalRoot,
        nativePath: raw.canonicalPath,
      }
    return {
      nativeSessionId: input.nativeSessionId,
      nativeTurnId: input.nativeTurnId!,
      ...(answer || plan ? { answer } : {}),
      ...(plan ? { plan } : {}),
      ...(retainedPlan ? { retainedPlan } : {}),
      ...(planBinding ? { planBinding } : {}),
      ...(artifact?.unavailable ? { planUnavailable: true } : {}),
      nativeStorageRoot: raw.canonicalRoot,
      nativePath: raw.canonicalPath,
    }
  }
  if (
    input.action === 'prepare' &&
    createHash('sha256').update(answer).digest('hex') !== input.responseHash
  )
    throw new Error('Claude native answer does not match the complete selected Pact answer.')
  const rawStart = sourceEntries.indexOf(rootEntry)
  const rawEnd = input.source
    ? sourceEntries.findIndex((entry) => entry.uuid === input.source!.nativeCutId) + 1
    : next < main.length
      ? sourceEntries.indexOf(main[next]!)
      : sourceEntries.length
  if (rawStart < 0 || rawEnd <= rawStart)
    throw new Error('Claude native turn boundary is incomplete.')
  const throughTurn = sourceEntries.slice(0, rawEnd)
  const cut = throughTurn.findLast(
    (entry) =>
      ['user', 'assistant', 'system', 'attachment'].includes(String(entry.type)) &&
      typeof entry.uuid === 'string' &&
      !entry.isSidechain,
  )?.uuid
  if (typeof cut !== 'string') throw new Error('No complete Claude native chain cutoff.')
  const frozen = sourceEntries.slice(0, sourceEntries.findIndex((entry) => entry.uuid === cut) + 1)
  const source = sourceStore
  // The SDK supplies the destination project key for both callbacks. Serve only the
  // already verified source cut to load, and pin that destination for publication.
  let targetKey: string | undefined
  let result: NativeForkFileResult | undefined
  const store: SessionStore = {
    load: async (key) => {
      if (
        key.subpath ||
        key.sessionId !== input.nativeSessionId ||
        !/^[a-z0-9-]+$/iu.test(key.projectKey) ||
        (targetKey !== undefined && key.projectKey !== targetKey) ||
        (sourceCwd === input.cwd) !== (key.projectKey === source.projectKey)
      )
        throw new Error('The SDK selected another native Session store.')
      targetKey = key.projectKey
      return frozen.map((entry) => decodeClaudeEntry(entry, input.nativeSessionId))
    },
    append: async (key, entries) => {
      if (
        key.subpath ||
        key.projectKey !== targetKey ||
        key.sessionId === input.nativeSessionId ||
        !UUID_PATTERN.test(key.sessionId) ||
        result
      )
        throw new Error('Invalid native Fork candidate.')
      const boundProjectDirectory = join(root, key.projectKey)
      let boundStore = source
      if (key.projectKey !== source.projectKey) {
        if ((await realpath(root)) !== source.canonicalRoot)
          throw new Error('The effective Claude native storage root changed.')
        const canonicalDirectory = join(source.canonicalRoot, key.projectKey)
        await mkdir(canonicalDirectory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
        const directoryIdentity = await lstat(canonicalDirectory, { bigint: true })
        if (
          !directoryIdentity.isDirectory() ||
          directoryIdentity.isSymbolicLink() ||
          (directoryIdentity.dev === source.directoryIdentity.dev &&
            directoryIdentity.ino === source.directoryIdentity.ino)
        )
          throw new Error('The destination native Fork store is not a distinct directory.')
        boundStore = {
          projectKey: key.projectKey,
          canonicalRoot: source.canonicalRoot,
          canonicalDirectory,
          directoryIdentity,
        }
      }
      const values: RecordValue[] = entries
      const canonicalRootNow = await realpath(root)
      const directory = await realpath(boundProjectDirectory)
      const directoryIdentity = await lstat(directory, { bigint: true })
      if (
        canonicalRootNow !== boundStore.canonicalRoot ||
        directory !== boundStore.canonicalDirectory ||
        !directoryIdentity.isDirectory() ||
        directoryIdentity.isSymbolicLink() ||
        directoryIdentity.dev !== boundStore.directoryIdentity.dev ||
        directoryIdentity.ino !== boundStore.directoryIdentity.ino
      )
        throw new Error('Native Fork store identity changed before its exclusive write.')
      const preparedOutput = prepareSerializedTranscriptOutput(values)
      const idMap = values
        .filter((entry) => Boolean(entry.forkedFrom))
        .map((entry): [string, string] => [
          String(assertObject(entry.forkedFrom).messageUuid),
          String(entry.uuid),
        ])
      const queuedCommandSourceMap = [...queuedCommandSources(values, key.sessionId, idMap)]
      const prefix = normalizeClaudeForkEntries(values, key.sessionId, idMap)
      result = {
        nativeSessionId: key.sessionId,
        nativeCutId: cut,
        prefixHash: canonicalHash(prefix),
        prefixBytes: Buffer.byteLength(JSON.stringify(prefix)),
        prefixRecords: prefix.length,
        idMap,
        ...(queuedCommandSourceMap.length ? { queuedCommandSourceMap } : {}),
        rawHash: '',
        rawBytes: 0,
        rawRecords: values.length,
        nativeStorageRoot: boundStore.canonicalRoot,
        nativePath: join(boundStore.canonicalDirectory, `${key.sessionId}.jsonl`),
        nativeProjectKey: key.projectKey,
        nativeProjectDevice: boundStore.directoryIdentity.dev.toString(),
        nativeProjectInode: boundStore.directoryIdentity.ino.toString(),
      }
      if (
        input.source &&
        (input.source.nativeCutId !== cut || input.source.prefixHash !== result.prefixHash)
      )
        throw new Error('Prepared Claude native prefix changed before Fork.')
      if (input.action !== 'fork') return
      await host.publishForkCandidate(result)
      const published = await publishAtomicClaudeForkFile({
        root,
        canonicalRoot: boundStore.canonicalRoot,
        projectDirectory: boundProjectDirectory,
        canonicalDirectory: boundStore.canonicalDirectory,
        directoryIdentity: boundStore.directoryIdentity,
        sessionId: key.sessionId,
        entries: values,
        preparedOutput,
      })
      Object.assign(result, published)
    },
  }
  await forkSession(input.nativeSessionId, {
    dir: input.cwd,
    upToMessageId: cut,
    sessionStore: store,
  })
  if (!result) throw new Error('Native SDK returned no Fork prefix.')
  return result
}
