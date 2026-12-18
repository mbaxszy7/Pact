import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'

import type {
  NativeForkFileInput,
  NativeForkFileResult,
  NativeForkHistoryReference,
} from './native-fork-files'

import { projectCollaborationAnswer } from './collaboration-answer'
import {
  assertObject,
  canonicalHash,
  isObject,
  isStableIdentity,
  MAX_BYTES,
  MAX_RECORDS,
  readTranscriptRecords,
  TEXT_BYTES,
  UUID_PATTERN,
  type RecordValue,
  type TranscriptReadResult,
} from './native-transcript-io'

export interface CodexForkWorkerHost {
  resolveHistoryReference(nativeSessionId: string): Promise<unknown>
}

async function resolveValidatedHistoryReference(
  host: CodexForkWorkerHost,
  nativeSessionId: string,
): Promise<NativeForkHistoryReference> {
  if (!UUID_PATTERN.test(nativeSessionId))
    throw new Error('Invalid native history parent identity.')
  const reference = await host.resolveHistoryReference(nativeSessionId)
  if (
    !isObject(reference) ||
    reference.nativeSessionId !== nativeSessionId ||
    typeof reference.path !== 'string' ||
    !reference.path ||
    reference.path.length > 4096 ||
    reference.historyMode !== 'paginated' ||
    Buffer.byteLength(JSON.stringify(reference)) > 8192
  ) {
    throw new Error('Native history parent resolution is invalid or unsupported.')
  }
  return {
    nativeSessionId,
    path: reference.path,
    historyMode: reference.historyMode,
  }
}

function validateCodexAnswer(
  entries: RecordValue[],
  selectedStart: number,
  selectedComplete: number,
  responseHash: string,
): void {
  const answerItems = new Map<string, { id: string; text: string; phase?: unknown }>()
  for (let index = selectedStart + 1; index <= selectedComplete; index++) {
    const entry = entries[index]!,
      payload = assertObject(entry.payload)
    if (
      entry.type !== 'response_item' ||
      payload.type !== 'message' ||
      payload.role !== 'assistant'
    )
      continue
    if (payload.parent_tool_call_id != null) continue
    if (!Array.isArray(payload.content))
      throw new Error('Codex native answer content is incomplete.')
    const text = payload.content
      .filter((block) => assertObject(block).type === 'output_text')
      .map((block) => {
        const value = assertObject(block).text
        if (typeof value !== 'string') throw new Error('Codex native text is incomplete.')
        return value
      })
      .join('')
    if (text) {
      const id = typeof payload.id === 'string' ? payload.id : `record:${index}`
      answerItems.set(id, { id, text, phase: payload.phase })
    }
  }
  const text = projectCollaborationAnswer([...answerItems.values()])
  if (createHash('sha256').update(text).digest('hex') !== responseHash)
    throw new Error('Codex complete native answer does not match the selected Pact answer.')
}

async function inspectPaginatedCodexRollout(
  input: NativeForkFileInput,
  raw: TranscriptReadResult,
  nativePath: string,
  storageRoot: string,
  host: CodexForkWorkerHost,
): Promise<NativeForkFileResult> {
  type Segment = {
    nativeSessionId: string
    start: number
    read: TranscriptReadResult
  }
  const seen = new Set<string>()
  let rawBytes = 0,
    rawRecords = 0,
    imageBytes = 0
  const resolve = async (
    id: string,
    path: string,
    depth: number,
    boundary?: { bytes: number; ordinal: number },
    initial?: TranscriptReadResult,
  ): Promise<{ entries: RecordValue[]; segments: Segment[] }> => {
    if (depth > 32 || seen.has(id))
      throw new Error('Native history has a cycle or exceeds its 32-parent depth limit.')
    seen.add(id)
    if (boundary && boundary.bytes > MAX_BYTES - rawBytes)
      throw new Error('Native history reference exceeds the remaining aggregate byte budget.')
    const read =
      initial ??
      (await readTranscriptRecords(
        path,
        storageRoot,
        boundary?.bytes,
        MAX_RECORDS - rawRecords,
        true,
        { expectedCanonicalRoot: storageRoot },
      ))
    rawBytes += read.rawBytes
    rawRecords += read.rawRecords
    imageBytes += read.imageBytes
    if (rawBytes - imageBytes > TEXT_BYTES)
      throw new Error('Resolved Native text exceeds its existing 8 MiB budget.')
    if (rawBytes > MAX_BYTES || rawRecords > MAX_RECORDS)
      throw new Error('Resolved native history exceeds its aggregate 32 MiB/10,000-record budget.')
    const first = read.entries[0],
      header = first && assertObject(first.payload)
    if (
      first?.type !== 'session_meta' ||
      !header ||
      header.id !== id ||
      (header.session_id !== undefined && header.session_id !== id) ||
      header.history_mode !== 'paginated' ||
      header.historyMode !== undefined ||
      typeof first.ordinal !== 'number' ||
      !Number.isSafeInteger(first.ordinal) ||
      first.ordinal < 0
    )
      throw new Error('Native paginated history has no exact header identity/mode/ordinal.')
    const start = first.ordinal
    if (read.entries.slice(1).some((entry) => entry.type === 'session_meta'))
      throw new Error('Native paginated file contains another unverified history header.')
    if (read.entries.some((entry, index) => entry.ordinal !== start + index))
      throw new Error('Native history has missing, duplicate or unordered original ordinals.')
    if (boundary && boundary.ordinal !== start + read.entries.length)
      throw new Error('Native history byte and exclusive ordinal bounds disagree.')
    let prior: { entries: RecordValue[]; segments: Segment[] } = { entries: [], segments: [] }
    if (header.history_base != null) {
      const base = assertObject(header.history_base)
      if (
        Object.keys(base).some(
          (key) => !['thread_id', 'end_ordinal_exclusive', 'end_byte_offset'].includes(key),
        ) ||
        typeof base.thread_id !== 'string' ||
        !UUID_PATTERN.test(base.thread_id) ||
        typeof base.end_ordinal_exclusive !== 'number' ||
        !Number.isSafeInteger(base.end_ordinal_exclusive) ||
        base.end_ordinal_exclusive <= 0 ||
        base.end_ordinal_exclusive !== start ||
        header.forked_from_ordinal_exclusive !== start ||
        typeof base.end_byte_offset !== 'number' ||
        !Number.isSafeInteger(base.end_byte_offset) ||
        base.end_byte_offset <= 0 ||
        base.end_byte_offset > MAX_BYTES
      )
        throw new Error('Native history reference has an unprovable byte/ordinal boundary.')
      if (depth >= 32 || seen.has(base.thread_id))
        throw new Error('Native history has a cycle or exceeds its 32-parent depth limit.')
      const parent = await resolveValidatedHistoryReference(host, base.thread_id)
      prior = await resolve(parent.nativeSessionId, parent.path, depth + 1, {
        bytes: base.end_byte_offset,
        ordinal: base.end_ordinal_exclusive,
      })
      if (prior.entries.length !== start)
        throw new Error('Native inherited history has an ordinal gap or overlap.')
    } else if (start !== 0)
      throw new Error('Native history begins after ordinal zero without a complete parent.')
    return {
      entries: [...prior.entries, ...read.entries],
      segments: [...prior.segments, { nativeSessionId: id, start, read }],
    }
  }
  const resolved = await resolve(input.nativeSessionId, nativePath, 0, undefined, raw),
    entries = resolved.entries
  // Every earlier file must remain the same through the last reference read.
  // Per-file stability alone misses a target append while its parent RPC waits.
  for (const segment of resolved.segments) {
    // oxlint-disable-next-line no-await-in-loop -- Recheck the bounded closure in order, with the target last.
    const current = await lstat(segment.read.originalPath, { bigint: true })
    if (
      !isStableIdentity(segment.read.identity, current) ||
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.nlink !== 1n ||
      // oxlint-disable-next-line no-await-in-loop -- Canonical identity is part of the same closure recheck.
      (await realpath(segment.read.originalPath)) !== segment.read.canonicalPath
    )
      throw new Error('Native history changed while its reference closure was inspected.')
  }
  if ((await realpath(input.storageRoot!)) !== storageRoot)
    throw new Error('Native history storage root changed during reference inspection.')
  const identity = assertObject(raw.entries[0]!.payload)
  if (input.witness && identity.forked_from_id !== input.witness.sourceNativeSessionId)
    throw new Error('Codex Fork immediate native lineage mismatch.')
  let active: string | undefined,
    selectedStart = -1,
    selectedEnd = -1
  const started = new Set<string>(),
    terminals: string[] = []
  const allowed = new Set([
    'session_meta',
    'response_item',
    'event_msg',
    'world_state',
    'turn_context',
    'token_usage_record',
    'compacted',
  ])
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!,
      payload = assertObject(entry.payload)
    if (!allowed.has(String(entry.type)))
      throw new Error('Native paginated history contains an unsupported context record type.')
    if (
      entry.type === 'world_state' &&
      (typeof payload.full !== 'boolean' || !isObject(payload.state))
    )
      throw new Error('Native world state is incomplete.')
    if (entry.type !== 'event_msg') continue
    if (['task_started', 'turn_started'].includes(String(payload.type))) {
      if (
        typeof payload.turn_id !== 'string' ||
        !payload.turn_id ||
        payload.turn_id.length > 1024 ||
        started.has(payload.turn_id) ||
        active
      )
        throw new Error('Native paginated history has an unpaired canonical Turn start.')
      started.add(payload.turn_id)
      active = payload.turn_id
      if (active === input.nativeTurnId) selectedStart = index
    } else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(String(payload.type))) {
      if (
        typeof payload.turn_id !== 'string' ||
        active !== payload.turn_id ||
        payload.error != null ||
        (payload.status != null && payload.status !== 'completed') ||
        (payload.turn_id === input.nativeTurnId && payload.type === 'turn_aborted')
      )
        throw new Error('Native paginated history has an unmatched or unsuccessful terminal.')
      terminals.push(payload.turn_id)
      active = undefined
      if (payload.turn_id === input.nativeTurnId) {
        selectedEnd = index + 1
        break
      }
    } else if (['task_aborted', 'task_failed', 'turn_failed'].includes(String(payload.type)))
      throw new Error('Native paginated history has an unsupported terminal marker.')
  }
  if (selectedStart < 0 || selectedEnd <= selectedStart || active)
    throw new Error('Codex has no exact completed paginated native Turn boundary.')
  if (input.witness) {
    if (
      raw.entries[0]!.ordinal !== selectedEnd ||
      identity.forked_from_ordinal_exclusive !== selectedEnd
    )
      throw new Error('The Native Fork reference does not end at its frozen completed Turn.')
    for (const entry of entries.slice(selectedEnd)) {
      const payload = assertObject(entry.payload)
      if (entry === raw.entries[0]) continue
      if (
        entry.type !== 'event_msg' ||
        payload.type !== 'thread_settings_applied' ||
        payload.thread_id !== input.nativeSessionId ||
        !isObject(payload.thread_settings)
      )
        throw new Error('The Native Fork candidate contains an extra Turn or unknown setup record.')
    }
  }
  if (input.responseHash)
    validateCodexAnswer(entries, selectedStart, selectedEnd - 1, input.responseHash)
  const prefixSegments: Array<{
    nativeSessionId: string
    endOrdinalExclusive: number
    endByteOffset: number
    rawHash: string
  }> = []
  let prefixBytes = 0
  for (const segment of resolved.segments) {
    const count = Math.min(segment.read.entries.length, Math.max(0, selectedEnd - segment.start))
    if (!count) continue
    const bytes = segment.read.lineEnds[count - 1],
      digest = segment.read.lineHashes[count - 1]
    if (!bytes || !digest)
      throw new Error('Native history has no exact original byte-cut evidence.')
    prefixBytes += bytes
    prefixSegments.push({
      nativeSessionId: segment.nativeSessionId,
      endOrdinalExclusive: segment.start + count,
      endByteOffset: bytes,
      rawHash: digest,
    })
  }
  const prefix = { domain: 'codex-paginated-native-bytes-prefix-v1', segments: prefixSegments }
  const prefixHash = canonicalHash(prefix),
    idMap: Array<[string, string]> = terminals.map((id) => [id, id])
  if (prefixBytes > MAX_BYTES)
    throw new Error('Native paginated prefix exceeds its serialized byte budget.')
  if (!input.witness) {
    // A child candidate inherits every included prefix segment and adds at least its own header.
    if (prefixSegments.length > 32)
      throw new Error('Native history has a cycle or exceeds its 32-parent depth limit.')
    if (selectedEnd + 1 > MAX_RECORDS)
      throw new Error('Resolved native history exceeds its aggregate 32 MiB/10,000-record budget.')
  }
  if (
    input.witness &&
    (prefixHash !== input.witness.sourcePrefixHash ||
      prefixHash !== input.witness.candidatePrefixHash ||
      JSON.stringify(idMap) !== JSON.stringify(input.witness.idMap))
  )
    throw new Error(
      'Native paginated opaque history or Turn identities differ from the frozen source.',
    )
  const rawHash = canonicalHash({
    domain: 'codex-paginated-resolved-native-bytes-v1',
    segments: resolved.segments.map((segment) => ({
      nativeSessionId: segment.nativeSessionId,
      endOrdinalExclusive: segment.start + segment.read.rawRecords,
      endByteOffset: segment.read.rawBytes,
      rawHash: segment.read.rawHash,
    })),
  })
  return {
    nativeSessionId: input.nativeSessionId,
    nativeCutId: input.nativeTurnId!,
    prefixHash,
    prefixBytes,
    prefixRecords: selectedEnd,
    idMap,
    rawHash,
    rawBytes,
    rawRecords,
    nativeStorageRoot: storageRoot,
    nativePath,
    initializedVerified:
      Boolean(input.witness?.initializedAt) &&
      rawHash === input.witness?.initializedPrefixHash &&
      rawBytes === input.witness?.initializedPrefixBytes &&
      rawRecords === input.witness?.initializedPrefixRecords,
  }
}

function normalizeCodexHarnessMetadata(value: unknown): RecordValue | undefined {
  if (value == null) return undefined
  const result = assertObject(value)
  if (result.client_authored !== undefined && typeof result.client_authored !== 'boolean')
    throw new Error('Native harness metadata has an invalid client-authored flag.')
  return { ...result, client_authored: result.client_authored ?? false }
}

export async function executeCodexNativeFork(
  input: NativeForkFileInput,
  host: CodexForkWorkerHost,
): Promise<NativeForkFileResult> {
  if (!input.path || !input.storageRoot)
    throw new Error('The native Codex rollout path is missing.')
  const raw = await readTranscriptRecords(
    input.path,
    input.storageRoot,
    undefined,
    MAX_RECORDS,
    input.historyMode === 'paginated',
    {
      expectedCanonicalRoot: input.witness?.nativeStorageRoot,
      expectedCanonicalPath: input.witness?.nativePath,
      expectedRootMismatchMessage: 'The effective Codex native storage root changed.',
      expectedPathMismatchMessage: 'The recorded Codex native Fork path changed.',
    },
  )
  const storageRoot = raw.canonicalRoot
  const nativePath = raw.canonicalPath
  const meta = raw.entries[0]
  if (meta?.type !== 'session_meta')
    throw new Error('Codex native rollout has no authoritative first session header.')
  const mode = assertObject(meta.payload).history_mode ?? 'legacy'
  if (input.historyMode !== undefined && input.historyMode !== mode)
    throw new Error('Codex native RPC and physical history modes disagree.')
  if (mode === 'paginated')
    return inspectPaginatedCodexRollout(input, raw, nativePath, storageRoot, host)
  // Validate the physical root again after RPC observation: a referenced/paginated
  // root can change between reads, and one local file is not its complete context.
  for (const header of raw.entries.filter((entry) => entry.type === 'session_meta')) {
    const payload = assertObject(header.payload)
    if (
      (payload.history_mode !== undefined && payload.history_mode !== 'legacy') ||
      payload.history_base != null ||
      payload.historyMode !== undefined
    )
      throw new Error(
        'Codex Fork requires legacy self-contained history without a native history-base reference.',
      )
  }
  const identity = assertObject(meta.payload)
  if (!identity || identity.id !== input.nativeSessionId)
    throw new Error('Codex native rollout identity mismatch.')
  if (input.witness && identity.forked_from_id !== input.witness.sourceNativeSessionId)
    throw new Error('Codex Fork lineage mismatch.')
  let selectedStart = -1,
    selectedComplete = -1
  const starts = new Set<string>(),
    completed = new Set<string>()
  const turnIdentityEvidence: Array<{ type: string; turnId: string; status: string }> = []
  const terminalTurns: string[] = []
  let activeTurn: string | undefined,
    prefixEnd = raw.entries.length
  for (let index = 0; index < raw.entries.length; index++) {
    const entry = raw.entries[index]!,
      payload = assertObject(entry.payload)
    if (entry.type !== 'event_msg') continue
    if (['task_started', 'turn_started'].includes(String(payload.type))) {
      if (selectedComplete >= 0) {
        prefixEnd = index
        break
      }
      if (
        typeof payload.turn_id !== 'string' ||
        !payload.turn_id ||
        payload.turn_id.length > 1024 ||
        starts.has(payload.turn_id) ||
        activeTurn
      )
        throw new Error(
          'Native Fork has duplicate, missing or unpaired canonical TurnStarted identity.',
        )
      starts.add(payload.turn_id)
      activeTurn = payload.turn_id
      turnIdentityEvidence.push({
        type: 'task_started',
        turnId: payload.turn_id,
        status: 'started',
      })
      if (payload.turn_id === input.nativeTurnId) selectedStart = index
    } else if (['task_complete', 'turn_complete'].includes(String(payload.type))) {
      if (
        typeof payload.turn_id !== 'string' ||
        activeTurn !== payload.turn_id ||
        completed.has(payload.turn_id) ||
        payload.error != null ||
        (payload.status != null && payload.status !== 'completed')
      )
        throw new Error(
          'Native Fork has an unmatched or unsuccessful canonical completion identity.',
        )
      completed.add(payload.turn_id)
      terminalTurns.push(payload.turn_id)
      activeTurn = undefined
      turnIdentityEvidence.push({
        type: 'task_complete',
        turnId: payload.turn_id,
        status: 'completed',
      })
      if (payload.turn_id === input.nativeTurnId) selectedComplete = index
    } else if (payload.type === 'turn_aborted') {
      if (
        typeof payload.turn_id !== 'string' ||
        activeTurn !== payload.turn_id ||
        payload.turn_id === input.nativeTurnId
      )
        throw new Error('Native Fork has an unmatched or selected unsuccessful terminal identity.')
      terminalTurns.push(payload.turn_id)
      activeTurn = undefined
      turnIdentityEvidence.push({
        type: payload.type,
        turnId: payload.turn_id,
        status: 'aborted',
      })
    } else if (['task_aborted', 'turn_failed', 'task_failed'].includes(String(payload.type)))
      throw new Error('Unsupported native terminal marker; no canonical retention proof exists.')
  }
  if (selectedStart < 0 || selectedComplete < selectedStart || activeTurn)
    throw new Error('Codex has no exact paired completed-turn native boundary.')
  if (input.witness && prefixEnd !== raw.entries.length)
    throw new Error(
      'The Native Fork candidate contains another canonical turn after its frozen cutoff.',
    )
  const opaqueRecords: RecordValue[] = []
  for (let index = 0; index < prefixEnd; index++) {
    const entry = raw.entries[index]!,
      payload = assertObject(entry.payload)
    if (entry.type === 'response_item') {
      const value = { ...payload }
      if (value.type === 'message') delete value.id // Only this top-level ID is provider-assigned.
      const harness = normalizeCodexHarnessMetadata(entry.metadata)
      opaqueRecords.push({
        type: entry.type,
        payload: value,
        ...(harness ? { metadata: harness } : {}),
      })
    } else if (entry.type === 'compacted') {
      if (typeof payload.message !== 'string')
        throw new Error('Native compaction message is missing.')
      const value = { ...payload }
      for (const key of ['compaction_response_id', 'latest_token_usage_record']) value[key] ??= null
      for (const key of [
        'replacement_history',
        'replacement_history_metadata',
        'guardian_history',
        'retained_context',
        'mcp_resource_origins',
        'window_number',
        'first_window_id',
        'previous_window_id',
        'window_id',
        'resume_metadata',
      ])
        if (value[key] == null) delete value[key]
      if (value.replacement_history != null && !Array.isArray(value.replacement_history))
        throw new Error('Native replacement history is not a complete array.')
      if (value.replacement_history_metadata != null) {
        if (
          !Array.isArray(value.replacement_history_metadata) ||
          !Array.isArray(value.replacement_history) ||
          value.replacement_history_metadata.length !== value.replacement_history.length
        )
          throw new Error(
            'Native replacement history metadata does not match its complete history.',
          )
        value.replacement_history_metadata = value.replacement_history_metadata.map((item) =>
          normalizeCodexHarnessMetadata(assertObject(item)),
        )
      }
      opaqueRecords.push({ type: entry.type, payload: value })
    } else if (entry.type === 'event_msg') {
      if (payload.type === 'error') {
        if (
          typeof payload.message !== 'string' ||
          Object.keys(payload).some((key) => !['type', 'message', 'codex_error_info'].includes(key))
        )
          throw new Error('Unsupported fields in a native error control record.')
        // Fixed-version replay and fork both exclude this standalone diagnostic.
        // Terminal error/status evidence is validated above and is never dropped.
        continue
      }
      if (
        ['task_started', 'turn_started', 'task_complete', 'turn_complete'].includes(
          String(payload.type),
        )
      )
        continue
      if (payload.type === 'thread_settings_applied') {
        if (input.witness && payload.thread_id !== input.nativeSessionId)
          throw new Error('Native Fork setup settings belong to another thread.')
        continue
      }
      if (payload.type === 'thread_rolled_back')
        throw new Error(
          'Native rollback context changes are not supported by this prefix verifier.',
        )
      // Canonical events are retained in full rather than guessed to be inert.
      opaqueRecords.push({ type: entry.type, payload })
    } else if (entry.type !== 'session_meta' && entry.type !== 'turn_context') {
      throw new Error(
        `Unsupported native context record type: ${typeof entry.type === 'string' ? entry.type.slice(0, 128) : 'invalid'}. It was not ignored.`,
      )
    }
  }
  if (!opaqueRecords.length) throw new Error('Codex native prefix is empty.')
  if (input.responseHash)
    validateCodexAnswer(raw.entries, selectedStart, selectedComplete, input.responseHash)
  const prefix = { domain: 'codex-native-prefix-v2', opaqueRecords, turnIdentityEvidence }
  const prefixHash = canonicalHash(prefix)
  if (
    input.witness &&
    (prefixHash !== input.witness.sourcePrefixHash ||
      prefixHash !== input.witness.candidatePrefixHash)
  )
    throw new Error(
      'Codex Fork complete native context or ordered turn identity evidence differs from the frozen prefix.',
    )
  const idMap = terminalTurns.map((turnId): [string, string] => [turnId, turnId])
  if (input.witness && JSON.stringify(input.witness.idMap) !== JSON.stringify(idMap))
    throw new Error('Codex retained canonical Turn identity map differs from its witness.')
  const initializedVerified =
    Boolean(input.witness?.initializedAt) &&
    raw.rawHash === input.witness?.initializedPrefixHash &&
    raw.rawBytes === input.witness?.initializedPrefixBytes &&
    raw.rawRecords === input.witness?.initializedPrefixRecords
  return {
    initializedVerified,
    nativeSessionId: input.nativeSessionId,
    nativeCutId: input.nativeTurnId!,
    prefixHash,
    prefixBytes: Buffer.byteLength(JSON.stringify(prefix)),
    prefixRecords: opaqueRecords.length,
    idMap,
    rawHash: raw.rawHash,
    rawBytes: raw.rawBytes,
    rawRecords: raw.rawRecords,
    nativeStorageRoot: storageRoot,
    nativePath,
  }
}
