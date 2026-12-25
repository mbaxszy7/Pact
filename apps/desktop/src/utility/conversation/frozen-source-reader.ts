import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import type {
  AgentCollaborationSourceReader,
  AgentSourceReadForm,
  AgentSourceTarget,
} from '@pact/agent-runtime'

import {
  COLLABORATION_PAGE_BYTES,
  COLLABORATION_PAGE_ITEMS,
  validSourceSelection,
  type RuntimeAgentId,
  FROZEN_SOURCE_DOCUMENT_SLICE_BYTES,
  SESSION_SEARCH_MAX_BYTES,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  collaborationSourceAnyReadSchema,
  collaborationSourceAnyReferencePayloadSchema,
  collaborationSourceIndexNavigation,
  collaborationSourceReferenceReadSchema,
  collaborationSourceWireReadSchema,
  collaborationSourceWireResultSchema,
  collaborationSourceNativeReadSchema,
  collaborationSourceNativeRootSchema,
  collaborationSourceNativeProofSchema,
  type CodexCollaborationSourceWireRead,
  type CollaborationSourceAnyRead,
  type CollaborationSourceCutoffTarget,
  type CollaborationSourceReadResult,
  type CollaborationSourceWireResult,
  type CollaborationSourceNativeRoot,
  type SourceReadStage,
  type SourceReadDiagnostic,
  sourceReadDiagnosticSchema,
} from '@pact/contracts'
import { VISION_RUN_BYTES, VISION_RUN_ITEMS, visionRegion } from '@pact/contracts/images'
import {
  fitTextToBudget,
  type ConversationRepository,
  type CutoffCatalogItem,
  type SessionHistoryScope,
} from '@pact/persistence'

import type { ConversationImages } from './conversation-images'

import { recordDiagnostic } from '../../diagnostics/utility-log'
import { SourceReadQueueAbortedError, SourceReadQueueFullError } from './source-read-queue'
import { AuthorizedImageTarget, type AuthorizedSource } from './source-tool-result'

const PAYLOAD_BYTES = 1200
const SOURCE_READ_TIMEOUT_MS = 10_000

/** Native-only closed failure facts. Original errors never cross this diagnostic seam. */
export class NativeSourceReadFailure extends Error {
  constructor(
    readonly stage: SourceReadStage,
    readonly readerEntered: boolean,
    readonly reason?: SourceReadDiagnostic['reason'],
  ) {
    super(
      reason === 'source_corrupt'
        ? reason
        : stage === 'original_capture'
          ? 'The original Run input Batch is unavailable.'
          : `Invalid Run source read at ${stage}.`,
    )
  }
}

function nativeStep<T>(
  enabled: boolean,
  stage: SourceReadStage,
  read: () => T,
  readerEntered = true,
): T {
  try {
    return read()
  } catch (error) {
    if (enabled && !(error instanceof NativeSourceReadFailure))
      throw new NativeSourceReadFailure(stage, readerEntered, sourceFailureReason(error))
    throw error
  }
}

function sourceFailureReason(error: unknown): SourceReadDiagnostic['reason'] {
  if (error instanceof NativeSourceReadFailure) return error.reason
  if (error instanceof SourceReadQueueFullError) return 'queue_full'
  if (error instanceof SourceReadQueueAbortedError) return 'cancelled'
  if (!(error instanceof Error)) return undefined
  if (error.name === 'ZodError') return 'invalid_selection'
  if (error.message.includes('timed out')) return 'timeout'
  if (error.message.includes('budget')) return 'page_budget'
  if (error.message.includes('retired')) return 'expired_grant'
  if (/authoriz|outside|capability/u.test(error.message)) return 'unauthorized'
  return sourceReadDiagnosticSchema.shape.reason.safeParse(error.message).data
}

export function sourceToolFailure(error: unknown): string {
  if (error instanceof NativeSourceReadFailure || error instanceof SourceReadQueueFullError)
    return error.message
  return sourceFailureReason(error) ?? 'Source read failed.'
}

/** One allowlisted failure per transport call. Never log raw arguments or diagnostic text. */
export function sourceFailureFacts(raw: unknown): SourceReadDiagnostic {
  const obj = raw && typeof raw === 'object' ? raw : {}
  return {
    version: 'source-read-failure-v1',
    form: Object.hasOwn(obj, 'context')
      ? 'nativeRoot'
      : Object.hasOwn(obj, 'sourceReference')
        ? 'sourceReference'
        : 'legacy',
    source:
      sourceReadDiagnosticSchema.shape.source.safeParse(Reflect.get(obj, 'source')).data ??
      'unknown',
    part: sourceReadDiagnosticSchema.shape.part.safeParse(Reflect.get(obj, 'part')).data,
    offset:
      sourceReadDiagnosticSchema.shape.offset.safeParse(Reflect.get(obj, 'offset')).data ?? null,
    nativeCallSha256: null,
    requestSha256: null,
    entryOwner: 'not_checked',
    rootBinding: 'not_checked',
    currentBeforeRead: 'not_checked',
    readerEntered: false,
    stage: 'unknown',
  }
}

export function reportSourceFailure(
  facts: SourceReadDiagnostic,
  runId: string | undefined,
  agentId: RuntimeAgentId,
  started: number,
  error?: unknown,
): void {
  try {
    if (error instanceof NativeSourceReadFailure) {
      facts.stage = error.stage
      facts.readerEntered = error.readerEntered
    }
    facts.reason =
      sourceFailureReason(error) ??
      facts.reason ??
      (facts.stage === 'page_budget'
        ? 'page_budget'
        : facts.stage === 'request_parse'
          ? 'invalid_selection'
          : facts.stage === 'page_read' || facts.stage === 'unknown'
            ? 'unknown'
            : 'unauthorized')
    if (facts.reason === 'revision_changed') facts.stage = 'revision'
    facts.durationMs = Math.max(0, Date.now() - started)
    recordDiagnostic({
      operation: 'source_read',
      phase: facts.reason === 'timeout' ? 'timeout' : 'failed',
      level: 'warn',
      scope: runId ? 'run' : 'process',
      ...(runId ? { runId } : {}),
      agentId,
      runtimeBoundary: 'source_read',
      sourceRead: facts,
    })
  } catch {
    /* Never interfere with tool delivery. */
  }
}

type Sources = Pick<
  ConversationRepository,
  | 'collaborationDocumentRow'
  | 'sourceDocumentAuthorized'
  | 'readPage'
  | 'readFrozenInputBatch'
  | 'readWorkflowInputs'
  | 'readRunSources'
  | 'readCutoffSource'
> & {
  readonly readSessionHistory?: ConversationRepository['readSessionHistory'] | undefined
  readonly searchSessionMessages?: ConversationRepository['searchSessionMessages'] | undefined
}

type SourceSelection = ReturnType<AgentCollaborationSourceReader['read']> &
  ({ kind: 'text' } | { kind: 'image'; target: AuthorizedImageTarget })

export interface FrozenSourceReaderOptions {
  readonly images?: ConversationImages | undefined
  readonly agentId?: RuntimeAgentId
  readonly signal?: AbortSignal
  readonly originalBatchId?: string | undefined
  readonly authorizedCutoffIds?: readonly string[]
  readonly history?: Omit<SessionHistoryScope, 'sessionId'> | undefined
  readonly allowSessionSearch?: boolean | undefined
  readonly maxSearchSequence?: number | undefined
}

/** Surrogate-safe UTF-8 byte slicing for L2 document pages (never splits surrogate pairs). */
function sliceUtf8Safe(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    let end = mid
    if (end > 0 && end < value.length) {
      const code = value.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    if (Buffer.byteLength(value.slice(0, end), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  let end = low
  if (end > 0 && end < value.length) {
    const code = value.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return value.slice(0, Math.max(1, end))
}

export type FrozenSourceTarget = AgentSourceTarget | CollaborationSourceCutoffTarget

function parseCutoffCatalogHeader(
  text: string,
  fallbackCutoffId: string,
): { cutoffId: string; sourceSessionId: string; maxMessageSequence: number } {
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid cutoff catalog header.')
  }
  const cutoffId = Reflect.get(parsed, 'cutoffId')
  const sourceSessionId = Reflect.get(parsed, 'sourceSessionId')
  const maxMessageSequence = Reflect.get(parsed, 'maxMessageSequence')
  if (
    typeof sourceSessionId !== 'string' ||
    typeof maxMessageSequence !== 'number' ||
    !Number.isInteger(maxMessageSequence)
  ) {
    throw new Error('Invalid cutoff catalog header.')
  }
  return {
    cutoffId: typeof cutoffId === 'string' ? cutoffId : fallbackCutoffId,
    sourceSessionId,
    maxMessageSequence,
  }
}

/** One root's source reader. Repository remains the sole owner of frozen source authority. */
export class FrozenSourceReader implements AgentCollaborationSourceReader {
  readonly identity: Readonly<{ runId: string; grant: string }>
  private key: Buffer | undefined = randomBytes(32)
  private readonly cancelled = (): void => this.retire()
  private readonly authorizedCutoffs: Set<string>
  private readonly history?: SessionHistoryScope | undefined
  private readonly allowSessionSearch: boolean
  private readonly maxSearchSequence?: number | undefined
  // Per-reader, at most one batch. No eviction while the turn can still
  // request a page. Overflow uses the existing self-contained reference.
  private readonly documentReferences = new Map<string, CollaborationSourceAnyRead>()
  private readonly agentId?: RuntimeAgentId | undefined
  private readonly signal?: AbortSignal | undefined
  private readonly originalBatchId?: string | undefined
  private readonly images: ConversationImages | undefined
  private readonly visionOwner = new AbortController()
  private deliveredImages = 0
  private deliveredBytes = 0
  private activeRead = false
  private readonly totals = { reads: 0, failures: 0, pageBytes: 0, maxDurationMs: 0 }

  constructor(
    identity: { runId: string; grant: string },
    private readonly sessionId: string,
    private readonly sources: Sources,
    private readonly current: () => boolean,
    private readonly defaultBatchId: () => string | undefined,
    options: FrozenSourceReaderOptions = {},
  ) {
    this.identity = Object.freeze({ ...identity })
    this.agentId = options.agentId
    this.images = options.images
    this.signal = options.signal
    this.originalBatchId = options.originalBatchId
    this.authorizedCutoffs = new Set(options.authorizedCutoffIds)
    this.history =
      options.history &&
      Object.freeze({
        ...options.history,
        sessionId,
        ...(options.history.workflowScope
          ? { workflowScope: Object.freeze({ ...options.history.workflowScope }) }
          : {}),
      })
    this.allowSessionSearch =
      options.allowSessionSearch === true &&
      !this.history?.workflowScope &&
      Number.isSafeInteger(options.maxSearchSequence ?? this.history?.throughSequence)
    this.maxSearchSequence = Math.min(
      options.maxSearchSequence ?? Number.MAX_SAFE_INTEGER,
      this.history?.throughSequence ?? Number.MAX_SAFE_INTEGER,
    )
    if (this.signal?.aborted) this.retire()
    else this.signal?.addEventListener('abort', this.cancelled, { once: true })
  }

  authorizeCutoffs(cutoffIds: readonly string[]): string[] {
    const added: string[] = []
    for (const id of cutoffIds) {
      if (id && !this.authorizedCutoffs.has(id)) {
        this.authorizedCutoffs.add(id)
        added.push(id)
      }
    }
    return added
  }

  revokeCutoffs(cutoffIds: readonly string[]): void {
    for (const id of cutoffIds) {
      if (id) this.authorizedCutoffs.delete(id)
    }
  }

  navigation(
    target: FrozenSourceTarget,
    form: AgentSourceReadForm,
  ): ReturnType<AgentCollaborationSourceReader['navigation']> {
    const native = form === 'nativeRoot'
    nativeStep(native, 'reader_current', () => this.assertCurrent())
    const request = nativeStep(native, 'navigation', () =>
      collaborationSourceAnyReadSchema.parse({ ...target, ...this.identity, offset: 0 }),
    )
    if (
      form !== 'legacy' ||
      request.source === 'cutoff' ||
      request.source === 'session_history' ||
      request.source === 'search'
    ) {
      nativeStep(native, 'navigation', () => this.explicitSelection(request))
      this.authorize(request, native)
    }
    return this.encodeNavigation(request, form)
  }

  // A catalog query already checked its whole page. Encode its children without N+1 root
  // lookups, then verify each target against current authorization on consumption.
  private encodeNavigation(
    request: CollaborationSourceAnyRead,
    form: AgentSourceReadForm,
  ): CodexCollaborationSourceWireRead {
    if (!this.key) throw Error('The source reader belongs to a retired Turn.')
    if (form === 'legacy') return request
    if (form === 'nativeRoot') {
      const { runId: _runId, grant: _grant, ...target } = request
      return nativeStep(true, 'navigation', () =>
        collaborationSourceNativeReadSchema.parse({
          ...(request.source === 'batch' && request.batchId === this.originalBatchId
            ? { source: 'root_batch' }
            : target),
          context: 'native-root-v1',
          offset: 0,
        }),
      )
    }
    const { offset: _offset, ...selection } = request
    const bytes = Buffer.from(
      JSON.stringify(
        collaborationSourceAnyReferencePayloadSchema.parse({
          version: 'pact-source-reference-v1',
          request: selection,
        }),
      ),
    )
    if (bytes.length > PAYLOAD_BYTES)
      throw new Error('Source reference payload exceeds its budget.')
    if (request.source === 'document' && request.document) {
      const ref = 'p2.' + createHmac('sha256', this.key).update(bytes).digest('base64url')
      if (
        this.documentReferences.size < MAX_READ_ONLY_DELEGATIONS_PER_TURN ||
        this.documentReferences.has(ref)
      ) {
        this.documentReferences.set(ref, request)
        return { sourceReference: ref, offset: 0 }
      }
    }
    const encoded = bytes.toString('base64url')
    const signature = createHmac('sha256', this.key).update(encoded).digest('base64url')
    return collaborationSourceReferenceReadSchema.parse({
      sourceReference: `p1.${encoded}.${signature}`,
      offset: 0,
    })
  }

  read(raw: unknown): SourceSelection {
    return this.readSelected(raw)
  }

  readNativeRoot(raw: unknown, root: CollaborationSourceNativeRoot): SourceSelection {
    return this.readSelected(
      raw,
      nativeStep(true, 'request_parse', () => collaborationSourceNativeRootSchema.parse(root)),
    )
  }

  private readSelected(raw: unknown, nativeRoot?: CollaborationSourceNativeRoot): SourceSelection {
    if (this.activeRead) {
      const busy = nativeRoot
        ? new NativeSourceReadFailure('page_read', true)
        : new Error('Another frozen source read is already active for this root.')
      throw busy
    }
    this.activeRead = true
    const started = Date.now()
    this.totals.reads++
    const deadline = started + SOURCE_READ_TIMEOUT_MS
    try {
      nativeStep(Boolean(nativeRoot), 'reader_current', () => this.assertCurrent())
      const native = nativeRoot
        ? nativeStep(true, 'request_parse', () => collaborationSourceNativeReadSchema.parse(raw))
        : undefined
      if (!native) collaborationSourceWireReadSchema.parse(raw)
      const submitted = native
        ? 'nativeRoot'
        : raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'sourceReference')
          ? 'sourceReference'
          : 'legacy'
      const reference =
        submitted === 'sourceReference'
          ? collaborationSourceReferenceReadSchema.parse(raw)
          : undefined
      const request = native
        ? nativeStep(true, 'request_parse', () =>
            collaborationSourceAnyReadSchema.parse({
              source:
                native.source === 'root_batch'
                  ? 'batch'
                  : native.source === 'root_document'
                    ? 'document'
                    : native.source,
              ...(native.source === 'cutoff' || native.source === 'session_history'
                ? {
                    cutoffId: native.cutoffId,
                    originMessageId: native.originMessageId,
                    imageId: native.imageId,
                    revision: native.revision,
                    ordinal: native.ordinal,
                    part: native.part,
                    ...(native.messageId === undefined ? {} : { messageId: native.messageId }),
                    ...(native.commentId === undefined ? {} : { commentId: native.commentId }),
                  }
                : {}),
              ...(native.source === 'search'
                ? {
                    query: native.query,
                    ...(native.limit === undefined ? {} : { limit: native.limit }),
                  }
                : {}),
              document:
                native.source === 'root_document'
                  ? nativeStep(true, 'repository_scope', () => {
                      const batch = this.sources.readFrozenInputBatch(
                        this.identity.runId,
                        nativeStep(true, 'original_capture', () => this.requireOriginalBatch()),
                        // Header roles do not hydrate unrelated Comment members.
                        native.part === 'comment' ? native.ordinal! - 1 : Number.MAX_SAFE_INTEGER,
                        (index) => index.members.length <= 1,
                      )
                      const document =
                        native.part === 'body'
                          ? batch.body
                          : native.part === 'user_information'
                            ? batch.userInformation
                            : batch.members.find((member) => member.ordinal === native.ordinal)
                                ?.body
                      if (!document) throw new Error('The original Batch source is unavailable.')
                      return document
                    })
                  : native.document,
              batchId:
                native.source === 'root_batch'
                  ? nativeStep(true, 'original_capture', () => this.requireOriginalBatch())
                  : native.batchId,
              offset: native.offset,
              ...this.identity,
            }),
          )
        : reference
          ? this.resolveReference(reference.sourceReference, reference.offset)
          : collaborationSourceAnyReadSchema.parse(raw)
      if (
        native ||
        request.source === 'cutoff' ||
        request.source === 'search' ||
        request.source === 'session_history' ||
        request.imageId ||
        request.originMessageId ||
        request.ordinal !== undefined ||
        request.revision !== undefined ||
        request.part !== undefined
      )
        nativeStep(Boolean(native), 'request_parse', () => this.explicitSelection(request))
      this.authorize(request, Boolean(native))
      const binding: CollaborationSourceWireResult['binding'] = {
        submitted,
        callerRunId: this.identity.runId,
        grantSha256: this.sha256(this.identity.grant),
        referenceSha256: reference ? this.sha256(reference.sourceReference) : null,
        ...(nativeRoot ? { nativeRoot } : {}),
      }
      let continuation: CodexCollaborationSourceWireRead = native ?? reference ?? request
      const wire = (page: CollaborationSourceReadResult): CollaborationSourceWireResult => ({
        ...page,
        ...collaborationSourceIndexNavigation(page.source, page.text, request.part),
        binding,
        ...(page.nextOffset === null
          ? {}
          : {
              nextRead: { ...continuation, offset: page.nextOffset },
            }),
      })
      const fits = (page: CollaborationSourceReadResult): boolean =>
        nativeStep(Boolean(native), 'page_budget', () => {
          if (Date.now() > deadline) {
            throw new Error('Reading the frozen source timed out.')
          }
          const wirePage = wire(page)
          const nativeProof = nativeRoot
            ? collaborationSourceNativeProofSchema.parse({
                version: 'pact-native-source-root-v1',
                root: nativeRoot,
                callerRunId: this.identity.runId,
                grantSha256: this.sha256(this.identity.grant),
                requestSha256: '0'.repeat(64),
                pageSha256: '0'.repeat(64),
              })
            : undefined
          if (
            Buffer.byteLength(
              JSON.stringify(nativeProof ? { page: wirePage, proof: nativeProof } : wirePage),
            ) > COLLABORATION_PAGE_BYTES
          ) {
            return false
          }
          const mcpEnvelope = {
            jsonrpc: '2.0',
            id: '0'.repeat(64),
            result: {
              content: [{ type: 'text', text: JSON.stringify(wirePage) }],
              ...(nativeProof ? { _meta: { pactSourceRoot: nativeProof } } : {}),
            },
          }
          return Buffer.byteLength(JSON.stringify(mcpEnvelope)) <= COLLABORATION_PAGE_BYTES
        })
      const readDocument = (document: NonNullable<CollaborationSourceAnyRead['document']>) =>
        nativeStep(Boolean(native), 'navigation', () =>
          this.navigation({ source: 'document', document }, submitted),
        )
      const readBatch = (batchId: string) =>
        nativeStep(Boolean(native), 'navigation', () =>
          this.navigation({ source: 'batch', batchId }, submitted),
        )
      const readCutoff = (target: CollaborationSourceCutoffTarget) =>
        nativeStep(Boolean(native), 'navigation', () =>
          this.encodeNavigation(
            { ...target, originMessageId: request.originMessageId, ...this.identity, offset: 0 },
            submitted,
          ),
        )
      let targetImage: AuthorizedImageTarget | undefined
      let page: CollaborationSourceReadResult
      if (request.source === 'document') {
        const document = request.document!
        const row = nativeStep(Boolean(native), 'page_read', () =>
          this.sources.collaborationDocumentRow(this.sessionId, document),
        )
        const original = nativeStep(Boolean(native), 'page_read', () =>
          this.sources.readPage({
            scope: 'collaboration-text',
            sessionId: this.sessionId,
            runId: row.sourceRunId ?? this.identity.runId,
            document,
            offset: request.offset,
          }),
        )
        if (original.scope !== 'collaboration-text' || original.offset !== request.offset)
          throw native
            ? new NativeSourceReadFailure('page_validation', true)
            : new Error('The document source changed.')
        let text = sliceUtf8Safe(original.text, FROZEN_SOURCE_DOCUMENT_SLICE_BYTES)
        const buildDocPage = (candidate: string): CollaborationSourceReadResult => ({
          source: request.source,
          document,
          text: candidate,
          offset: request.offset,
          nextOffset:
            request.offset + candidate.length < document.chars
              ? request.offset + candidate.length
              : null,
        })
        while (text.length > 1 && !fits(buildDocPage(text))) {
          let nextLen = Math.max(1, Math.floor(text.length * 0.75))
          if (nextLen < text.length && /[\uD800-\uDBFF]/u.test(text[nextLen - 1]!)) {
            nextLen = Math.max(1, nextLen - 1)
          }
          text = text.slice(0, nextLen)
        }
        page = buildDocPage(text)
      } else if (request.source === 'search' || request.source === 'session_history') {
        page = nativeStep(Boolean(native), 'page_read', () =>
          this.historyPage(
            request,
            submitted,
            fits,
            (revision) => {
              if (request.revision === undefined)
                continuation = this.encodeNavigation({ ...request, revision }, submitted)
            },
            (target) => {
              targetImage = target
            },
          ),
        )
      } else if (request.source === 'batch') {
        const readPart = (
          document: NonNullable<CollaborationSourceAnyRead['document']>,
          part: 'body' | 'user_information' | 'comment',
          ordinal?: number,
        ) => {
          const explicit = readDocument(document)
          return native && request.batchId === this.originalBatchId
            ? collaborationSourceNativeReadSchema.parse({
                context: 'native-root-v1',
                source: 'root_document',
                part,
                ...(ordinal === undefined ? {} : { ordinal }),
                offset: 0,
              })
            : explicit
        }
        const project = (index: ReturnType<Sources['readFrozenInputBatch']>) => ({
          source: request.source,
          offset: request.offset,
          nextOffset: index.hasMore ? index.nextOrdinal + 1 : null,
          text: JSON.stringify({
            ...index,
            ...(index.body ? { bodyRead: readPart(index.body, 'body') } : {}),
            ...(index.userInformation
              ? { userInformationRead: readPart(index.userInformation, 'user_information') }
              : {}),
            members: index.members.map((member) => ({
              ...member,
              bodyRead: readPart(member.body, 'comment', member.ordinal),
            })),
          }),
        })
        page = project(
          nativeStep(Boolean(native), 'page_read', () =>
            this.sources.readFrozenInputBatch(
              request.runId,
              request.batchId ?? this.defaultBatchId()!,
              request.offset - 1,
              (index) => fits(project(index)),
            ),
          ),
        )
      } else if (request.source === 'inputs') {
        const project = (index: ReturnType<Sources['readWorkflowInputs']>) => ({
          source: request.source,
          offset: request.offset,
          nextOffset: index.nextOffset,
          text: JSON.stringify({
            ...index,
            items: index.items.map((item) => ({
              ...item,
              batchRead: readBatch(item.batch.id),
              ...(item.body ? { bodyRead: readDocument(item.body) } : {}),
            })),
          }),
        })
        page = project(
          nativeStep(Boolean(native), 'page_read', () =>
            this.sources.readWorkflowInputs(request.runId, request.offset, (index) =>
              fits(project(index)),
            ),
          ),
        )
      } else if (request.source === 'cutoff') {
        const cutoffId = request.cutoffId!
        const part = request.part
        if (
          !part ||
          part === 'terminal' ||
          part === 'conversation' ||
          part === 'images' ||
          part === 'image'
        )
          throw Error('invalid_selection')
        const project = (index: {
          offset: number
          nextOffset: number | null
          text: string
          items?: CutoffCatalogItem[]
        }): CollaborationSourceReadResult => {
          if (part === 'comments') {
            const parsed: unknown = JSON.parse(index.text)
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              !Array.isArray(Reflect.get(parsed, 'items'))
            ) {
              throw new Error('Invalid cutoff comments index.')
            }
            const rawItemsValue =
              typeof parsed === 'object' && parsed !== null && 'items' in parsed
                ? parsed.items
                : undefined
            const rawItems: Record<string, unknown>[] = Array.isArray(rawItemsValue)
              ? rawItemsValue.filter(
                  (entry): entry is Record<string, unknown> =>
                    typeof entry === 'object' && entry !== null,
                )
              : []
            const projectedItems: Record<string, unknown>[] = []
            for (const item of rawItems) {
              const commentId = item.commentId
              if (typeof commentId !== 'string') {
                projectedItems.push(item)
                continue
              }
              projectedItems.push(
                Object.assign({}, item, {
                  commentRead: readCutoff({
                    source: 'cutoff',
                    cutoffId,
                    part: 'comment',
                    commentId,
                  }),
                }),
              )
            }
            return {
              source: 'cutoff',
              text: JSON.stringify({
                ...parsed,
                items: projectedItems,
              }),
              offset: index.offset,
              nextOffset: index.nextOffset,
            }
          }
          if (part !== 'catalog') {
            return {
              source: 'cutoff',
              text: index.text,
              offset: index.offset,
              nextOffset: index.nextOffset,
            }
          }
          const header = parseCutoffCatalogHeader(index.text, cutoffId)
          const items = (index.items ?? []).map((item) => {
            const messageRead = readCutoff({
              source: 'cutoff',
              cutoffId: header.cutoffId,
              part: 'message',
              messageId: item.messageId,
            })
            if (!item.hasComments) {
              return Object.assign({}, item, { messageRead })
            }
            return Object.assign({}, item, {
              messageRead,
              commentsRead: readCutoff({
                source: 'cutoff',
                cutoffId: header.cutoffId,
                part: 'comments',
                messageId: item.messageId,
              }),
            })
          })
          return {
            source: 'cutoff',
            text: JSON.stringify({
              ...header,
              items,
            }),
            offset: index.offset,
            nextOffset: index.nextOffset,
          }
        }
        page = project(
          nativeStep(Boolean(native), 'page_read', () =>
            this.sources.readCutoffSource(
              {
                cutoffId,
                part,
                ...(request.messageId ? { messageId: request.messageId } : {}),
                ...(request.commentId ? { commentId: request.commentId } : {}),
                offset: request.offset,
              },
              (index) => fits(project(index)),
            ),
          ),
        )
      } else {
        const project = (index: ReturnType<Sources['readRunSources']>) => ({
          source: request.source,
          offset: request.offset,
          nextOffset: index.nextOffset,
          text: JSON.stringify({
            ...index,
            items: index.items.map((item) => ({
              ...item,
              documents: item.documents.map((entry) => ({
                ...entry,
                read: readDocument(entry.source),
              })),
              ...(item.inputBatchRef ? { batchRead: readBatch(item.inputBatchRef.id) } : {}),
            })),
          }),
        })
        page = project(
          nativeStep(Boolean(native), 'page_read', () =>
            this.sources.readRunSources(request.runId, request.offset, (index) =>
              fits(project(index)),
            ),
          ),
        )
      }
      const result = nativeStep(Boolean(native), 'page_validation', () =>
        collaborationSourceWireResultSchema.parse(wire(page)),
      )
      if (!fits(page))
        nativeStep(Boolean(native), 'page_budget', () => {
          throw new Error('The source page and its proof exceed the page budget.')
        })
      if (result.nextOffset !== null && result.nextOffset <= result.offset)
        nativeStep(Boolean(native), 'cursor', () => {
          throw new Error('The frozen source cursor did not advance.')
        })
      if (
        request.source === 'session_history' ||
        request.source === 'search' ||
        request.originMessageId
      )
        this.assertCurrent()
      this.totals.pageBytes += Buffer.byteLength(JSON.stringify(result))
      return targetImage
        ? { kind: 'image', target: targetImage, submitted, request, page: result }
        : { kind: 'text', submitted, request, page: result }
    } catch (error) {
      this.totals.failures++
      throw error
    } finally {
      this.totals.maxDurationMs = Math.max(this.totals.maxDurationMs, Date.now() - started)
      this.activeRead = false
    }
  }

  retire(): void {
    if (!this.key) return
    this.signal?.removeEventListener('abort', this.cancelled)
    this.visionOwner.abort()
    this.documentReferences.clear()
    this.key?.fill(0)
    this.key = undefined
    if (this.totals.reads) {
      try {
        recordDiagnostic({
          operation: 'source_read',
          phase: 'completed',
          level: 'info',
          scope: 'run',
          sessionId: this.sessionId,
          runId: this.identity.runId,
          ...(this.agentId ? { agentId: this.agentId } : {}),
          sourceReadSummary: { ...this.totals },
        })
      } catch {
        /* Diagnostics must not block retirement. */
      }
    }
  }

  private assertCurrent(): void {
    if (!this.key || !this.current())
      throw new Error('The source reader belongs to a retired Turn.')
  }

  private requireOriginalBatch(): string {
    nativeStep(true, 'reader_current', () => this.assertCurrent())
    if (!this.originalBatchId) throw new Error('The original Run input Batch is unavailable.')
    return this.originalBatchId
  }

  private requireKey(): Buffer {
    this.assertCurrent()
    return this.key!
  }

  private historyPage(
    request: CollaborationSourceAnyRead,
    form: AgentSourceReadForm,
    fits: (page: CollaborationSourceReadResult) => boolean,
    pinRevision: (revision: number) => void,
    bindTarget: (target: AuthorizedImageTarget) => void,
  ): CollaborationSourceReadResult {
    const { source, offset } = request
    const scope = this.history
    const page = (text: string, nextOffset: number | null = null) => ({
      source,
      offset,
      text,
      nextOffset,
    })
    const search =
      source === 'search'
        ? this.sources.searchSessionMessages!(this.sessionId, request.query!, {
            limit: request.limit,
            maxBytes: SESSION_SEARCH_MAX_BYTES,
            maxSequence: this.maxSearchSequence,
            afterSequence: scope?.afterSequence,
          })
        : undefined
    if (!scope || !this.sources.readSessionHistory) {
      if (search) return page(JSON.stringify(search))
      throw Error('unauthorized')
    }
    const result = this.sources.readSessionHistory(
      scope,
      request,
      search?.hits.map((h) => h.messageId),
    )
    if ('revision' in result) pinRevision(result.revision)
    if (result.kind === 'image') {
      const images = this.images
      if (!images) throw Error('source_missing')
      const { image, revision } = result
      const { region, detailCount } = visionRegion(image.width, image.height, offset)
      const pinned = { ...request, revision }
      const read = { ...this.encodeNavigation(pinned, form), offset }
      const view = offset === 0 ? 'overview' : 'detail'
      const assertCurrent = () => {
        this.assertCurrent()
        const current = this.sources.readSessionHistory!(scope, pinned)
        if (
          current.kind !== 'image' ||
          current.image.storageObjectId !== image.storageObjectId ||
          current.image.sha256 !== image.sha256 ||
          current.image.bytes !== image.bytes ||
          current.image.width !== image.width ||
          current.image.height !== image.height ||
          current.image.mediaType !== image.mediaType
        )
          throw Error('file_changed')
      }
      bindTarget(
        new AuthorizedImageTarget(
          region,
          (signal, respondBy) => {
            if (this.deliveredImages >= VISION_RUN_ITEMS || this.deliveredBytes >= VISION_RUN_BYTES)
              throw Error('cap_exceeded')
            return images.prepareVision({
              sessionId: this.sessionId,
              image,
              offset,
              signal,
              owner: this.visionOwner.signal,
              respondBy,
              assertCurrent,
            })
          },
          (bytes) => {
            assertCurrent()
            if (bytes) {
              if (
                this.deliveredImages >= VISION_RUN_ITEMS ||
                this.deliveredBytes + bytes > VISION_RUN_BYTES
              )
                throw Error('cap_exceeded')
              this.deliveredImages++
              this.deliveredBytes += bytes
            }
          },
          (facts) => {
            Object.assign(facts, {
              source: 'session_history',
              part: 'image',
              delivery: view,
              imageRawBytes: image.bytes,
              originalWidth: image.width,
              originalHeight: image.height,
            })
          },
        ),
      )
      return page(
        JSON.stringify({
          untrusted: true,
          view,
          region,
          detailCount,
          originalWidth: image.width,
          originalHeight: image.height,
          read,
          ...(detailCount
            ? { detail: 'Set only read.offset to 1..detailCount to inspect any region.' }
            : {}),
        }),
        offset < detailCount ? offset + 1 : null,
      )
    }
    if (result.kind === 'text') {
      const fitted = fitTextToBudget(result.text, 0, offset, result.total, (text, next) =>
        fits(page(text, next)),
      )
      return page(fitted.text, fitted.nextOffset)
    }
    if (result.kind === 'cutoff') throw Error('invalid_selection')
    const navigate = (target: AgentSourceTarget) =>
      this.encodeNavigation({ ...target, ...this.identity, offset: 0 }, form)
    const entries =
      result.kind === 'catalog'
        ? result.rows.map((row) => {
            const { cutoffId, ...item } = row
            const target = {
              source: 'session_history' as const,
              messageId: row.messageId,
              revision: row.revision,
            }
            return {
              ...item,
              messageRead: navigate({ ...target, part: 'message' }),
              ...(row.imageCount ? { imagesRead: navigate({ ...target, part: 'images' }) } : {}),
              ...(row.hasComments
                ? { commentsRead: navigate({ ...target, part: 'comments' }) }
                : {}),
              ...(row.terminalCount !== 0
                ? { terminalRead: navigate({ ...target, part: 'terminal' }) }
                : {}),
              ...(row.conversationCount !== 0
                ? { conversationRead: navigate({ ...target, part: 'conversation' }) }
                : {}),
              ...(cutoffId
                ? {
                    cutoffRead: navigate({
                      source: 'cutoff',
                      cutoffId,
                      part: 'catalog',
                      originMessageId: row.messageId,
                    }),
                  }
                : {}),
            }
          })
        : []
    if (search) {
      const byId = new Map(entries.map((entry) => [entry.messageId, entry]))
      const hits = search.hits.flatMap((hit) => {
        const item = byId.get(hit.messageId)
        if (!item) return []
        const { messageRead, commentsRead, terminalRead, conversationRead, imagesRead } = item
        return [{ ...hit, messageRead, commentsRead, terminalRead, conversationRead, imagesRead }]
      })
      for (;;) {
        const candidate = page(
          JSON.stringify({
            ...search,
            hits,
            truncated: search.truncated || hits.length < search.hits.length,
          }),
        )
        if (Buffer.byteLength(candidate.text) <= SESSION_SEARCH_MAX_BYTES && fits(candidate))
          return candidate
        if (hits.length <= 1) throw Error('page_budget')
        hits.pop()
      }
    }
    const items =
      result.kind === 'images'
        ? result.rows.map((row) =>
            Object.assign(row, {
              imageRead: navigate({
                source: 'session_history',
                part: 'image',
                messageId: request.messageId,
                imageId: row.imageId,
                revision: result.revision,
              }),
            }),
          )
        : result.kind === 'comments'
          ? result.rows.map((row) =>
              Object.assign(row, {
                commentRead: navigate({
                  source: 'session_history',
                  part: 'comment',
                  messageId: request.messageId,
                  commentId: row.commentId,
                  revision: result.revision,
                }),
              }),
            )
          : entries
    const count = items.length
    items.length = Math.min(count, COLLABORATION_PAGE_ITEMS)
    for (;;) {
      const last = items.at(-1)
      const next =
        last && items.length < count
          ? 'sequence' in last
            ? scope.throughSequence - last.sequence + 1
            : ('ordinal' in last ? last.ordinal : last.position) + 1
          : null
      const candidate = page(JSON.stringify({ untrusted: true, items }), next)
      if (fits(candidate)) return candidate
      if (items.length <= 1) throw Error('page_budget')
      items.pop()
    }
  }

  private explicitSelection(request: CollaborationSourceAnyRead): void {
    if (!validSourceSelection(request))
      throw Error('A source reference requires its exact explicit selection.')
  }

  private authorize(request: CollaborationSourceAnyRead, native = false): void {
    nativeStep(native, 'reader_current', () => this.assertCurrent())
    nativeStep(native, 'repository_scope', () => {
      if (request.runId !== this.identity.runId || request.grant !== this.identity.grant)
        throw new Error('This source capability does not belong to the current root.')
      if (
        this.history?.workflowScope &&
        (request.source === 'cutoff' || request.source === 'handoff_sources')
      )
        throw Error('The source is outside this frozen workflow.')
      if (request.source === 'document') {
        if (!request.document) throw new Error('Supply the frozen document reference.')
        this.sources.collaborationDocumentRow(this.sessionId, request.document)
        if (!this.sources.sourceDocumentAuthorized(request.runId, request.document))
          throw new Error('The document is outside this Run authorization.')
      } else if (request.source === 'batch') {
        const batchId = request.batchId ?? this.defaultBatchId()
        if (!batchId) throw new Error('The frozen input Batch is unavailable.')
        this.sources.readFrozenInputBatch(request.runId, batchId, -1)
      } else if (request.source === 'inputs')
        this.sources.readWorkflowInputs(request.runId, request.offset)
      else if (request.source === 'cutoff') {
        if (request.originMessageId && this.history && this.sources.readSessionHistory) {
          this.sources.readSessionHistory(this.history, request)
        } else if (!this.authorizedCutoffs.has(request.cutoffId!)) {
          throw new Error('The cutoff source is outside this Run authorization.')
        }
      } else if (request.source === 'session_history') {
        if (!this.history || !this.sources.readSessionHistory)
          throw Error('Session history is not authorized for this Run.')
      } else if (request.source === 'search') {
        if (!this.allowSessionSearch || typeof this.sources.searchSessionMessages !== 'function') {
          throw new Error('Session history search is not authorized for this Run.')
        }
        if (!request.query) {
          throw new Error('Supply a non-empty query for session history search.')
        }
      }
      // handoff_sources has no caller-selected grant. The exact current Run
      // was checked above and readRunSources validates its cursor on consumption.
    })
  }

  private resolveReference(sourceReference: string, offset: number): CollaborationSourceAnyRead {
    if (sourceReference.startsWith('p2.')) {
      const target = this.documentReferences.get(sourceReference)
      if (!target) throw new Error('Source reference authentication failed.')
      return collaborationSourceAnyReadSchema.parse({ ...target, offset })
    }
    const parts = /^p1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u.exec(sourceReference)
    if (!parts) throw new Error('Source reference encoding is unavailable.')
    const encoded = parts[1]!
    const signature = Buffer.from(parts[2]!, 'base64url')
    const expected = createHmac('sha256', this.requireKey()).update(encoded).digest()
    if (
      signature.toString('base64url') !== parts[2] ||
      signature.length !== expected.length ||
      !timingSafeEqual(signature, expected)
    )
      throw new Error('Source reference authentication failed.')
    const bytes = Buffer.from(encoded, 'base64url')
    if (bytes.length > PAYLOAD_BYTES || bytes.toString('base64url') !== encoded)
      throw new Error('Source reference payload is invalid.')
    const payload = collaborationSourceAnyReferencePayloadSchema.parse(
      JSON.parse(bytes.toString('utf8')),
    )
    const request = collaborationSourceAnyReadSchema.parse({ ...payload.request, offset })
    this.explicitSelection(request)
    return request
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex')
  }
}

/** Shared transport seam; submitted arguments reach the borrowed owner without normalization. */
export function readFrozenSourceTool(
  identity: { runId: string; grant: string },
  raw: unknown,
  reader: AgentCollaborationSourceReader,
  authenticatedNativeRoot?: CollaborationSourceNativeRoot,
): AuthorizedSource {
  if (reader.identity.runId !== identity.runId || reader.identity.grant !== identity.grant)
    nativeStep(
      Boolean(authenticatedNativeRoot),
      'page_validation',
      () => {
        throw new Error('The source reader does not belong to this root.')
      },
      false,
    )
  const result = authenticatedNativeRoot
    ? nativeStep(true, 'unknown', () => reader.readNativeRoot?.(raw, authenticatedNativeRoot))
    : reader.read(raw)
  if (!result) throw new NativeSourceReadFailure('page_validation', false)
  const request = result.request
  const page = nativeStep(Boolean(authenticatedNativeRoot), 'page_validation', () =>
    collaborationSourceWireResultSchema.parse(result.page),
  )
  if (
    page.binding.submitted !== result.submitted ||
    page.binding.callerRunId !== identity.runId ||
    page.binding.grantSha256 !== createHash('sha256').update(identity.grant).digest('hex') ||
    (authenticatedNativeRoot &&
      (page.binding.submitted !== 'nativeRoot' ||
        page.binding.nativeRoot?.threadId !== authenticatedNativeRoot.threadId ||
        page.binding.nativeRoot.turnId !== authenticatedNativeRoot.turnId))
  )
    nativeStep(Boolean(authenticatedNativeRoot), 'page_validation', () => {
      throw new Error('The source page binding does not match this reader.')
    })
  if (
    request.runId !== identity.runId ||
    request.grant !== identity.grant ||
    page.source !== request.source ||
    page.offset !== request.offset ||
    (page.nextOffset !== null && page.nextOffset <= page.offset) ||
    (request.source === 'document' &&
      (!request.document ||
        page.document?.id !== request.document.id ||
        page.document.sha256 !== request.document.sha256 ||
        page.document.bytes !== request.document.bytes ||
        page.document.chars !== request.document.chars))
  )
    nativeStep(Boolean(authenticatedNativeRoot), 'page_validation', () => {
      throw new Error('The frozen source page does not match this request.')
    })
  if (request.source === 'session_history' && request.part === 'image') {
    if (!('target' in result) || !(result.target instanceof AuthorizedImageTarget))
      throw Error('unauthorized')
    return { kind: 'image', target: result.target, page }
  }
  return { kind: 'text', page }
}

/** Build an authenticated cutoff catalog navigator when the run owns a `FrozenSourceReader`. */
export function cutoffSourceNavigator(
  reader: AgentCollaborationSourceReader | undefined,
  form: AgentSourceReadForm,
): ((cutoffId: string) => CodexCollaborationSourceWireRead) | undefined {
  return reader instanceof FrozenSourceReader
    ? (cutoffId) => reader.navigation({ source: 'cutoff', cutoffId, part: 'catalog' }, form)
    : undefined
}
