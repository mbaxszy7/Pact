import { z } from 'zod'

/** Transport limits apply to each physical page, never to complete durable content. */
export const COLLABORATION_PAGE_ITEMS = 24
export const COLLABORATION_PAGE_BYTES = 48 * 1024
export const FROZEN_SOURCE_DOCUMENT_SLICE_BYTES = 28 * 1024
export const SESSION_SEARCH_MAX_BYTES = 24 * 1024
export const SESSION_SEARCH_MAX_RESULTS = 12
export const SESSION_SEARCH_MAX_QUERY_CHARS = 200
export const COLLABORATION_DISPLAY_TEXT_RULES =
  'Explain the task, plan version, findings and user decisions in natural language. Keep private source identities, grants, hashes and protocol fields out of user-facing prose. Cite checked file/line or source evidence when relevant.'

export const collaborationDocumentSchema = z.strictObject({
  id: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().nonnegative(),
  chars: z.number().int().nonnegative(),
})
export type CollaborationDocument = z.infer<typeof collaborationDocumentSchema>

export const collaborationInputBatchReferenceSchema = z.strictObject({
  id: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  memberCount: z.number().int().nonnegative(),
})
export type CollaborationInputBatchReference = z.infer<
  typeof collaborationInputBatchReferenceSchema
>

export const collaborationSourceCutoffPartSchema = z.enum([
  'catalog',
  'message',
  'comments',
  'comment',
])
export type CollaborationSourceCutoffPart = z.infer<typeof collaborationSourceCutoffPartSchema>

const collaborationSourceReadWithCutoffSchema = z.strictObject({
  runId: z.string().uuid(),
  grant: z.string().uuid(),
  source: z
    .enum(['document', 'batch', 'inputs', 'handoff_sources', 'cutoff', 'search'])
    .default('document'),
  document: collaborationDocumentSchema.optional(),
  batchId: z.string().uuid().optional(),
  cutoffId: z.string().uuid().optional(),
  part: collaborationSourceCutoffPartSchema.optional(),
  messageId: z.string().uuid().optional(),
  commentId: z.string().uuid().optional(),
  query: z.string().trim().min(1).max(SESSION_SEARCH_MAX_QUERY_CHARS).optional(),
  limit: z.number().int().min(1).max(SESSION_SEARCH_MAX_RESULTS).optional(),
  offset: z.number().int().nonnegative(),
})

/**
 * Legacy 4-source routing schema preserved with exact static and runtime parity for routing evidence verification.
 */
export const collaborationSourceReadSchema = z.strictObject({
  runId: z.string().uuid(),
  grant: z.string().uuid(),
  source: z.enum(['document', 'batch', 'inputs', 'handoff_sources']).default('document'),
  document: collaborationDocumentSchema.optional(),
  batchId: z.string().uuid().optional(),
  offset: z.number().int().nonnegative(),
})
export type CollaborationSourceRead = z.infer<typeof collaborationSourceReadSchema>

/** Full host-owned frozen source schema admitting both routing sources and conversation cutoffs. */
export const collaborationSourceAnyReadSchema = collaborationSourceReadWithCutoffSchema
export type CollaborationSourceAnyRead = z.infer<typeof collaborationSourceAnyReadSchema>

export const collaborationSourceCutoffTargetSchema = z
  .strictObject({
    source: z.literal('cutoff'),
    cutoffId: z.string().uuid(),
    part: collaborationSourceCutoffPartSchema,
    messageId: z.string().uuid().optional(),
    commentId: z.string().uuid().optional(),
  })
  .refine(
    (value) =>
      value.part === 'catalog'
        ? value.messageId === undefined && value.commentId === undefined
        : value.part === 'comment'
          ? value.messageId === undefined && value.commentId !== undefined
          : value.messageId !== undefined && value.commentId === undefined,
    'Supply only messageId for message/comments reads, or commentId for a single cutoff comment read.',
  )
export type CollaborationSourceCutoffTarget = z.infer<typeof collaborationSourceCutoffTargetSchema>

/** Fixed native Tool schema. Authentication and the exclusive request forms are checked by its owner. */
export const collaborationSourceWireReadSchema = z.strictObject({
  sourceReference: z.string().min(1).max(2048).optional(),
  runId: z.string().uuid().optional(),
  grant: z.string().uuid().optional(),
  source: z.enum(['document', 'batch', 'inputs', 'handoff_sources', 'cutoff', 'search']).optional(),
  document: collaborationDocumentSchema.optional(),
  batchId: z.string().uuid().optional(),
  cutoffId: z.string().uuid().optional(),
  part: collaborationSourceCutoffPartSchema.optional(),
  messageId: z.string().uuid().optional(),
  commentId: z.string().uuid().optional(),
  query: z.string().trim().min(1).max(SESSION_SEARCH_MAX_QUERY_CHARS).optional(),
  limit: z.number().int().min(1).max(SESSION_SEARCH_MAX_RESULTS).optional(),
  offset: z.number().int().nonnegative(),
})
export type CollaborationSourceWireRead = z.infer<typeof collaborationSourceWireReadSchema>
/** Codex supplies caller identity through its request metadata, never through model arguments. */
export const collaborationSourceNativeReadSchema = z
  .strictObject({
    context: z.literal('native-root-v1'),
    source: z.enum([
      'document',
      'batch',
      'root_batch',
      'root_document',
      'inputs',
      'handoff_sources',
      'cutoff',
      'search',
    ]),
    part: z
      .enum([
        'body',
        'user_information',
        'clarification_answer',
        'comment',
        'catalog',
        'message',
        'comments',
      ])
      .optional(),
    ordinal: z.number().int().nonnegative().optional(),
    document: collaborationDocumentSchema.optional(),
    batchId: z.string().uuid().optional(),
    cutoffId: z.string().uuid().optional(),
    messageId: z.string().uuid().optional(),
    commentId: z.string().uuid().optional(),
    query: z.string().trim().min(1).max(SESSION_SEARCH_MAX_QUERY_CHARS).optional(),
    limit: z.number().int().min(1).max(SESSION_SEARCH_MAX_RESULTS).optional(),
    offset: z.number().int().nonnegative(),
  })
  .refine(
    (value) =>
      value.source === 'search'
        ? value.query !== undefined &&
          value.document === undefined &&
          value.batchId === undefined &&
          value.cutoffId === undefined &&
          value.messageId === undefined &&
          value.commentId === undefined &&
          value.part === undefined &&
          value.ordinal === undefined
        : value.query !== undefined || value.limit !== undefined
          ? false
          : value.source === 'root_document'
            ? value.document === undefined &&
              value.batchId === undefined &&
              value.cutoffId === undefined &&
              value.messageId === undefined &&
              value.commentId === undefined &&
              (value.part === 'body' ||
                value.part === 'user_information' ||
                value.part === 'clarification_answer' ||
                value.part === 'comment') &&
              (value.part === 'comment' ? value.ordinal !== undefined : value.ordinal === undefined)
            : value.source === 'cutoff'
              ? value.document === undefined &&
                value.batchId === undefined &&
                value.ordinal === undefined &&
                value.cutoffId !== undefined &&
                (value.part === 'catalog' ||
                  value.part === 'message' ||
                  value.part === 'comments' ||
                  value.part === 'comment') &&
                (value.part === 'catalog'
                  ? value.messageId === undefined && value.commentId === undefined
                  : value.part === 'comment'
                    ? value.messageId === undefined && value.commentId !== undefined
                    : value.messageId !== undefined && value.commentId === undefined)
              : value.part === undefined &&
                value.ordinal === undefined &&
                value.cutoffId === undefined &&
                value.messageId === undefined &&
                value.commentId === undefined &&
                (value.source === 'document'
                  ? value.document !== undefined && value.batchId === undefined
                  : value.source === 'batch'
                    ? value.batchId !== undefined && value.document === undefined
                    : value.document === undefined && value.batchId === undefined),
    'Supply only the explicit target for this native source selection.',
  )
export const codexCollaborationSourceWireReadSchema = collaborationSourceWireReadSchema.extend({
  context: z.literal('native-root-v1').optional(),
  source: z
    .enum([
      'document',
      'batch',
      'root_batch',
      'root_document',
      'inputs',
      'handoff_sources',
      'cutoff',
      'search',
    ])
    .optional(),
  part: z
    .enum([
      'body',
      'user_information',
      'clarification_answer',
      'comment',
      'catalog',
      'message',
      'comments',
    ])
    .optional(),
  ordinal: z.number().int().nonnegative().optional(),
})
export type CodexCollaborationSourceWireRead = z.infer<
  typeof codexCollaborationSourceWireReadSchema
>
export const collaborationSourceNativeRootSchema = z.strictObject({
  threadId: z.string().min(1).max(1024),
  turnId: z.string().min(1).max(1024),
})
export type CollaborationSourceNativeRoot = z.infer<typeof collaborationSourceNativeRootSchema>
export const collaborationSourceNativeProofSchema = z.strictObject({
  version: z.literal('pact-native-source-root-v1'),
  root: collaborationSourceNativeRootSchema,
  callerRunId: z.string().uuid(),
  grantSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  pageSha256: z.string().regex(/^[a-f0-9]{64}$/u),
})
export const collaborationSourceReferenceReadSchema = z.strictObject({
  sourceReference: z.string().min(1).max(2048),
  offset: z.number().int().nonnegative(),
})
export const collaborationSourceReferencePayloadSchema = z.strictObject({
  version: z.literal('pact-source-reference-v1'),
  request: collaborationSourceReadSchema.omit({ offset: true }),
})
export const collaborationSourceAnyReferencePayloadSchema = z.strictObject({
  version: z.literal('pact-source-reference-v1'),
  request: collaborationSourceAnyReadSchema.omit({ offset: true }),
})

const collaborationSourcePageShape = {
  source: z.enum(['document', 'batch', 'inputs', 'handoff_sources', 'cutoff', 'search']),
  text: z.string(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  document: collaborationDocumentSchema.optional(),
}
export const collaborationSourceReadResultSchema = z
  .strictObject(collaborationSourcePageShape)
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= COLLABORATION_PAGE_BYTES,
    'Source page exceeds its byte budget.',
  )
export type CollaborationSourceReadResult = z.infer<typeof collaborationSourceReadResultSchema>

/** Direct navigation mirrors the legacy index text; it carries no new authority. */
export const collaborationSourceIndexNavigationSchema = z.strictObject({
  bodyRead: codexCollaborationSourceWireReadSchema.optional(),
  userInformationRead: codexCollaborationSourceWireReadSchema.optional(),
  clarificationAnswerRead: codexCollaborationSourceWireReadSchema.optional(),
  members: z
    .array(
      z.strictObject({
        commentId: z.string().uuid(),
        bodyRead: codexCollaborationSourceWireReadSchema,
      }),
    )
    .max(COLLABORATION_PAGE_ITEMS)
    .optional(),
  items: z
    .array(
      z.strictObject({
        batchRead: codexCollaborationSourceWireReadSchema.optional(),
        bodyRead: codexCollaborationSourceWireReadSchema.optional(),
        messageRead: codexCollaborationSourceWireReadSchema.optional(),
        commentsRead: codexCollaborationSourceWireReadSchema.optional(),
        commentRead: codexCollaborationSourceWireReadSchema.optional(),
        documents: z
          .array(
            z.strictObject({
              key: z.string(),
              read: codexCollaborationSourceWireReadSchema,
            }),
          )
          .optional(),
      }),
    )
    .max(COLLABORATION_PAGE_ITEMS)
    .optional(),
})
export type CollaborationSourceIndexNavigation = z.infer<
  typeof collaborationSourceIndexNavigationSchema
>

/** Pure bounded wire projection; the caller still owns page size and source authorization. */
export function collaborationSourceIndexNavigation(
  source: CollaborationSourceReadResult['source'],
  text: string,
  part?: CollaborationSourceCutoffPart,
): CollaborationSourceIndexNavigation {
  if (source === 'document' || source === 'search') return {}
  const object = z.record(z.string(), z.unknown())
  if (source === 'cutoff') {
    if (part === 'message' || part === 'comment') return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {}
    }
    const index = object.safeParse(parsed)
    if (!index.success || !Array.isArray(index.data['items'])) return {}
    const items = z.array(object).parse(index.data['items'])
    return collaborationSourceIndexNavigationSchema.parse({
      items: items.map((item) => {
        const value: Record<string, unknown> = {}
        if (item['messageRead'] !== undefined) value['messageRead'] = item['messageRead']
        if (item['commentsRead'] !== undefined) value['commentsRead'] = item['commentsRead']
        if (item['commentRead'] !== undefined) value['commentRead'] = item['commentRead']
        if (item['bodyRead'] !== undefined) value['bodyRead'] = item['bodyRead']
        return value
      }),
    })
  }
  const index = object.parse(JSON.parse(text))
  if (source === 'batch') {
    const members = z.array(object).parse(index['members'])
    return collaborationSourceIndexNavigationSchema.parse({
      ...(index['bodyRead'] === undefined ? {} : { bodyRead: index['bodyRead'] }),
      ...(index['userInformationRead'] === undefined
        ? {}
        : { userInformationRead: index['userInformationRead'] }),
      ...(index['clarificationAnswerRead'] === undefined
        ? {}
        : { clarificationAnswerRead: index['clarificationAnswerRead'] }),
      members: members.map((member) => ({
        commentId: member['commentId'],
        bodyRead: member['bodyRead'],
      })),
    })
  }
  const items = z.array(object).parse(index['items'])
  return collaborationSourceIndexNavigationSchema.parse({
    items: items.map((item) => {
      const value: Record<string, unknown> = {}
      if (item['batchRead'] !== undefined) value['batchRead'] = item['batchRead']
      if (item['bodyRead'] !== undefined) value['bodyRead'] = item['bodyRead']
      if (source === 'handoff_sources')
        value['documents'] = z
          .array(object)
          .parse(item['documents'])
          .map((document) => ({ key: document['key'], read: document['read'] }))
      return value
    }),
  })
}

/** Host facts are distinct from the fields the model actually submitted. */
export const collaborationSourceWireResultSchema = z
  .strictObject({
    ...collaborationSourcePageShape,
    ...collaborationSourceIndexNavigationSchema.shape,
    binding: z.strictObject({
      submitted: z.enum(['legacy', 'sourceReference', 'nativeRoot']),
      callerRunId: z.string().uuid(),
      grantSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      referenceSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .nullable(),
      nativeRoot: collaborationSourceNativeRootSchema.optional(),
    }),
    nextRead: codexCollaborationSourceWireReadSchema.optional(),
  })
  .refine(
    (value) =>
      (value.binding.submitted === 'nativeRoot') === (value.binding.nativeRoot !== undefined),
    'Only an authenticated native source page carries a Native Root binding.',
  )
  .superRefine((value, ctx) => {
    const actual = collaborationSourceIndexNavigationSchema.parse({
      ...(value.bodyRead === undefined ? {} : { bodyRead: value.bodyRead }),
      ...(value.userInformationRead === undefined
        ? {}
        : { userInformationRead: value.userInformationRead }),
      ...(value.clarificationAnswerRead === undefined
        ? {}
        : { clarificationAnswerRead: value.clarificationAnswerRead }),
      ...(value.members === undefined ? {} : { members: value.members }),
      ...(value.items === undefined ? {} : { items: value.items }),
    })
    if (Object.keys(actual).length === 0) return
    try {
      const expected = collaborationSourceIndexNavigation(value.source, value.text)
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        ctx.addIssue({
          code: 'custom',
          message: 'Direct Source navigation differs from the frozen index.',
        })
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'Direct Source navigation requires its matching index.',
      })
    }
  })
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= COLLABORATION_PAGE_BYTES,
    'Source page exceeds its byte budget.',
  )
export type CollaborationSourceWireResult = z.infer<typeof collaborationSourceWireResultSchema>

export interface CollaborationMarkdownNode {
  type: 'root' | 'element' | 'text'
  tagName?: string | undefined
  value?: string | undefined
  properties?: Record<string, string | number | boolean | string[]> | undefined
  children?: CollaborationMarkdownNode[] | undefined
}
export const collaborationMarkdownNodeSchema: z.ZodType<CollaborationMarkdownNode> = z.lazy(() =>
  z.strictObject({
    type: z.enum(['root', 'element', 'text']),
    tagName: z
      .enum([
        'a',
        'p',
        'span',
        'strong',
        'em',
        'del',
        'code',
        'pre',
        'blockquote',
        'ol',
        'ul',
        'li',
        'h1',
        'h2',
        'h3',
        'h4',
        'h5',
        'h6',
        'table',
        'thead',
        'tbody',
        'tr',
        'th',
        'td',
        'hr',
        'br',
        'img',
        'input',
      ])
      .optional(),
    value: z.string().optional(),
    properties: z
      .partialRecord(
        z.enum([
          'href',
          'title',
          'alt',
          'src',
          'className',
          'start',
          'align',
          'type',
          'checked',
          'disabled',
          'data-pact-node-id',
          'data-pact-projection-start',
          'data-pact-projection-end',
        ]),
        z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
      )
      .optional(),
    children: z.array(collaborationMarkdownNodeSchema).optional(),
  }),
)
export function collaborationMarkdownTreeWithinBudget(root: CollaborationMarkdownNode): boolean {
  const stack: Array<{ node: CollaborationMarkdownNode; depth: number }> = [
    { node: root, depth: 0 },
  ]
  let count = 0
  while (stack.length) {
    const item = stack.pop()!
    if (++count > 512 || item.depth > 64) return false
    for (const node of item.node.children ?? []) {
      if (stack.length >= 512) return false
      stack.push({ node, depth: item.depth + 1 })
    }
  }
  return true
}
export const collaborationMarkdownPageSchema = z
  .strictObject({
    ordinal: z.number().int().nonnegative(),
    visibleStart: z.number().int().nonnegative(),
    visibleEnd: z.number().int().nonnegative(),
    tree: collaborationMarkdownNodeSchema,
    visibleText: z.string().max(4096),
  })
  .refine(
    (page) => collaborationMarkdownTreeWithinBudget(page.tree),
    'Markdown projection exceeds its node or stack budget.',
  )

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256HexUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!
      const w2 = w[i - 2]!
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((word) => word.toString(16).padStart(8, '0')).join('')
}

export const COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS = 256
export const COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS = 1024

/** Deterministic bounded encoding shared by adapter admission, persistence, and cold recovery. */
export function encodeBoundedCollaborationIdentity(
  raw: string,
  maxChars = COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS,
): string {
  if (raw.length <= maxChars) return raw
  const digest = sha256HexUtf8(raw)
  const suffix = `:sha256:${digest}`
  const prefixLimit = Math.max(0, maxChars - suffix.length)
  return `${raw.slice(0, prefixLimit)}${suffix}`
}

export function encodeBoundedOpenPlanCallKey(rawCallKey: string): string {
  return encodeBoundedCollaborationIdentity(rawCallKey, COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS)
}

export function encodeBoundedOpenPlanProgressToken(rawToken: string): string {
  return encodeBoundedCollaborationIdentity(rawToken, COLLABORATION_BOUNDED_IDENTITY_MAX_CHARS)
}

/** Single canonical native Plan ID shared by live promotion and cold Open-mode recovery. */
export function buildBoundedNativePlanId(nativeSessionId: string, suffixId: string): string {
  const direct = `${nativeSessionId}:${suffixId}`
  if (direct.length <= COLLABORATION_NATIVE_PLAN_ID_MAX_CHARS) return direct
  const digest = sha256HexUtf8(`${nativeSessionId}\0${suffixId}`)
  return `${nativeSessionId.slice(0, 480)}:sha256:${digest}`
}
