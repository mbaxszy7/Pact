import { z } from 'zod'

import { validateRemoteWorkspaceRelativePath } from './path-guards.js'
import { jsonUtf8WithinBytes } from './utf8.js'

export const CODE_INTELLIGENCE_TIMEOUT_MS = {
  query: {
    hover: { warm: 6_000, cold: 45_000 },
    locations: { warm: 12_000, cold: 50_000 },
    symbols: { warm: 12_000, cold: 50_000 },
  },
  main: { hover: 49_000, locations: 54_000, symbols: 54_000 },
  remote: { query: 60_000, control: 35_000 },
} as const

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w.:-]+$/u)
const serverId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\w.-]+$/u)
const path = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\0\r\n]+$/u)
const relativePath = z
  .string()
  .max(1024)
  .refine((p) => validateRemoteWorkspaceRelativePath(p).ok)
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const revision = z.int().nonnegative()
const displayName = z.string().min(1).max(256)
const languageId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\w.+#-]+$/u)
const flag = z.boolean().optional()
const session = { sessionId: id }
const lease = { ...session, leaseId: id }
const operation = { ...lease, operationId: id }
const optionalLease = { ...session, leaseId: id.optional(), operationId: id }
export const codeBuiltinServerIdSchema = z.enum([
  'typescript',
  'angular',
  'vue',
  'python',
  'go',
  'rust',
  'cpp',
  'java',
])
export const codeServerAvailabilitySchema = z.enum([
  'builtin',
  'available',
  'missing',
  'disabled',
  'untrusted_workspace',
  'dependencies_missing',
  'incompatible_version',
  'invalid_executable',
  'approval_invalidated',
  'blocked_by_policy',
])
export const codeServerPhaseSchema = z.enum([
  'idle',
  'probing',
  'starting',
  'initializing',
  'ready',
  'degraded',
  'stopping',
  'failed',
])
export const codePartialReasonSchema = z.enum([
  'item_limit',
  'byte_limit',
  'deadline',
  'resource_limit',
  'supplemental_unavailable',
])
export const codeUnsupportedReasonSchema = z.enum([
  'historical_snapshot_unsupported',
  'server_unavailable',
  'capability_unsupported',
  'content_stale',
])
export const codeSourceKindSchema = z.enum([
  'file',
  'diff_modified',
  'diff_checkpoint_modified',
  'diff_original',
  'deleted',
])
// LSP positions are zero-based UTF-16 code units.
export const codePositionSchema = z.strictObject({
  line: z.int().min(0).max(0x7fffffff),
  character: z.int().min(0).max(0x7fffffff),
})
export const codeRangeSchema = z
  .strictObject({ start: codePositionSchema, end: codePositionSchema })
  .refine(
    ({ start, end }) =>
      start.line < end.line || (start.line === end.line && start.character <= end.character),
  )
const target = {
  range: codeRangeSchema,
  selectionRange: codeRangeSchema,
  previewLine: z.string().max(1024).optional(),
}
const dependency = { targetId: id, displayName, packageLabel: displayName.optional(), languageId }
export const codeTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workspace'), relativePath, ...target }),
  z.strictObject({ kind: z.literal('dependency'), ...dependency, ...target }),
])
export const codeSymbolItemSchema = z.strictObject({
  name: z.string().min(1).max(512),
  kind: z.int().min(1).max(26),
  containerName: z.string().max(512).optional(),
  target: codeTargetSchema,
})
export const workspaceTextSearchHitSchema = z.strictObject({
  relativePath,
  range: codeRangeSchema,
  previewLine: z.string().max(1024),
})
export const codeServerStatusSchema = z.strictObject({
  serverId,
  displayName,
  availability: codeServerAvailabilitySchema,
  phase: codeServerPhaseSchema,
  executablePath: path.optional(),
  nodeExecutablePath: path.optional(),
  engineKind: z.enum(['tsgo', 'ts-legacy']).optional(),
  compatibilityIssue: z
    .enum(['node_missing', 'node_incompatible', 'jdk_missing', 'jdk_incompatible'])
    .optional(),
  trustedWorkspace: flag,
  serverGeneration: id.optional(),
})
const statuses = z.array(codeServerStatusSchema).max(24)
const workspace = { ...session, projectId: id, workspaceGeneration: id, statuses }
const override = {
  enabled: flag,
  executablePath: path.optional(),
  nodeExecutablePath: path.optional(),
}
const approval = {
  approvedSha256Fingerprint: hash.optional(),
  trustedWorkspaceCanonicalPath: path.optional(),
}
const projectOverride = { ...override, projectId: id, serverId, trustedWorkspace: flag }

function plainJson(value: unknown, depth = 0): boolean {
  if (depth > 24) return false
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    Number.isFinite(value)
  )
    return true
  if (typeof value !== 'object') return false
  if (Array.isArray(value))
    return value.length <= 8192 && value.every((v) => plainJson(v, depth + 1))
  return (
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.entries(value).every(([k, v]) => k !== '__proto__' && plainJson(v, depth + 1))
  )
}
const initializationOptions = z.custom<Record<string, unknown>>(
  (v) =>
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    plainJson(v) &&
    jsonUtf8WithinBytes(v, 16384),
)
export const customCodeServerSchema = z
  .strictObject({
    id: serverId.refine((v) => !codeBuiltinServerIdSchema.safeParse(v).success),
    displayName,
    languageIds: z.array(languageId).min(1).max(8),
    fileExtensions: z
      .array(
        z
          .string()
          .min(1)
          .max(32)
          .regex(/^\.?[\w+-][\w.+-]*$/u),
      )
      .min(1)
      .max(12),
    executablePath: path,
    nodeExecutablePath: path.optional(),
    args: z
      .array(
        z
          .string()
          .max(256)
          .regex(/^[^\0]*$/u),
      )
      .max(16),
    initializationOptions: initializationOptions.optional(),
    enabled: z.boolean(),
    scope: z.enum(['global', 'project']),
    projectId: id.optional(),
    trustedWorkspace: flag,
  })
  .refine((s) => (s.scope === 'project') === (s.projectId !== undefined))
const customServers = z.array(customCodeServerSchema).max(16)
export const codeIntelligenceSettingsSchema = z
  .strictObject({
    revision,
    servers: z
      .array(z.strictObject({ serverId: codeBuiltinServerIdSchema, ...override, ...approval }))
      .max(8),
    projectOverrides: z.array(z.strictObject({ ...projectOverride, ...approval })).max(64),
    customServers: z.array(customCodeServerSchema.safeExtend(approval)).max(16),
  })
  .refine(
    (s) =>
      new Set(s.servers.map((v) => v.serverId)).size === s.servers.length &&
      new Set(s.customServers.map((v) => v.id)).size === s.customServers.length &&
      new Set(s.projectOverrides.map((v) => JSON.stringify([v.projectId, v.serverId]))).size ===
        s.projectOverrides.length &&
      jsonUtf8WithinBytes(s, 1024 * 1024),
  )
export const codeIntelligenceChangedSchema = z.strictObject({
  type: z.literal('code-intelligence.changed'),
  sessionId: id.optional(),
  projectId: id.optional(),
  workspaceGeneration: id.optional(),
  statuses: statuses.optional(),
  settingsRevision: revision.optional(),
})
export const attachCodeIntelligenceInputSchema = z.strictObject(session)
export const attachCodeIntelligenceResultSchema = z.strictObject({ ...workspace, leaseId: id })
export const releaseCodeIntelligenceInputSchema = z.strictObject({ leaseId: id })
export const releaseCodeIntelligenceResultSchema = z.strictObject({ released: z.boolean() })
export const getCodeIntelligenceStatusInputSchema = z.strictObject({
  ...session,
  leaseId: id.optional(),
})
export const getCodeIntelligenceStatusResultSchema = z.strictObject({
  ...workspace,
  settingsRevision: revision,
  customServers,
})
export const reprobeCodeIntelligenceServerInputSchema = z.strictObject({
  ...session,
  serverId: serverId.optional(),
  refreshPath: flag,
  restart: flag,
  testHandshake: flag,
})
export const reprobeCodeIntelligenceServerResultSchema = z.strictObject({
  statuses,
  handshake: z.strictObject({ serverId, ok: z.boolean() }).optional(),
})
const expectedRevision = revision
export const configureCodeIntelligenceServerInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('set_builtin_override'),
    expectedRevision,
    serverId: codeBuiltinServerIdSchema,
    ...override,
    clearExecutablePath: flag,
    clearNodeExecutablePath: flag,
  }),
  z.strictObject({
    action: z.literal('set_project_override'),
    expectedRevision,
    ...projectOverride,
    sessionId: id.optional(),
    clear: flag,
  }),
  z.strictObject({
    action: z.literal('upsert_custom_server'),
    expectedRevision,
    server: customCodeServerSchema,
    sessionId: id.optional(),
  }),
  z.strictObject({ action: z.literal('delete_custom_server'), expectedRevision, serverId }),
])
export const configureCodeIntelligenceServerResultSchema = z.strictObject({
  revision,
  statuses,
  customServers,
})
export const selectCodeIntelligenceExecutableInputSchema = z.strictObject({
  titleKind: z.enum(['server', 'node']),
})
export const selectCodeIntelligenceExecutableResultSchema = z.strictObject({
  path: path.nullable(),
})
const sourceKind = codeSourceKindSchema
export const syncCodeIntelligenceDocumentsInputSchema = z
  .strictObject({
    ...lease,
    documents: z
      .array(z.strictObject({ relativePath, expectedContentHash: hash.optional(), sourceKind }))
      .max(16),
  })
  .refine(
    ({ documents }) => new Set(documents.map((d) => d.relativePath)).size === documents.length,
  )
export const syncCodeIntelligenceDocumentsResultSchema = z.strictObject({
  synced: z.array(relativePath).max(16),
  unsupported: z
    .array(z.strictObject({ relativePath, reason: codeUnsupportedReasonSchema }))
    .max(16),
})
const location = {
  ...operation,
  relativePath,
  contentHash: hash,
  sourceKind,
  position: codePositionSchema,
}
const provider = {
  serverId: serverId.optional(),
  unsupportedReason: codeUnsupportedReasonSchema.optional(),
}
const list = { truncated: z.boolean(), partialReason: codePartialReasonSchema.optional() }
const boundedList = (v: unknown) => jsonUtf8WithinBytes(v, 256 * 1024)
export const queryCodeLocationsInputSchema = z.strictObject({
  ...location,
  kind: z.enum(['definition', 'typeDefinition', 'implementation', 'references']),
  includeDeclaration: flag,
})
export const queryCodeLocationsResultSchema = z
  .strictObject({ ...provider, ...list, targets: z.array(codeTargetSchema).max(500) })
  .refine(boundedList)
export const readCodeHoverInputSchema = z.strictObject(location)
export const readCodeHoverResultSchema = z.strictObject({
  ...provider,
  hover: z
    .strictObject({ markdown: z.string().max(65536), range: codeRangeSchema.optional() })
    .nullable(),
})
export const readCodeSymbolsInputSchema = z
  .strictObject({
    ...operation,
    kind: z.enum(['document', 'workspace']),
    relativePath: relativePath.optional(),
    contentHash: hash.optional(),
    sourceKind: sourceKind.optional(),
    query: z.string().max(512).optional(),
  })
  .refine((v) => v.kind === 'workspace' || !!(v.relativePath && v.contentHash && v.sourceKind))
export const readCodeSymbolsResultSchema = z
  .strictObject({ ...provider, ...list, symbols: z.array(codeSymbolItemSchema).max(500) })
  .refine(boundedList)
export const searchWorkspaceTextInputSchema = z.strictObject({
  ...optionalLease,
  query: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[^\r\n\0]+$/u),
  caseSensitive: flag,
  wholeWord: flag,
})
export const searchWorkspaceTextResultSchema = z
  .strictObject({
    ...list,
    hits: z.array(workspaceTextSearchHitSchema).max(500),
    scopeApplied: z.strictObject({
      maxFileBytes: z.int().positive(),
      respectIgnoreFiles: z.boolean(),
      excludedSensitiveFiles: z.boolean(),
    }),
  })
  .refine(boundedList)
export const readCodeTargetInputSchema = z.strictObject({ ...lease, targetId: id })
export const readCodeTargetResultSchema = z
  .strictObject({
    ...dependency,
    content: z.string().max(4194304),
    contentHash: hash,
    lineCount: z.int().positive(),
    byteLength: z.int().min(0).max(4194304),
  })
  .refine((v) => jsonUtf8WithinBytes(v, 7 * 1024 * 1024 - 1))
export const cancelCodeIntelligenceRequestInputSchema = z.strictObject(optionalLease)
export const cancelCodeIntelligenceRequestResultSchema = z.strictObject({ cancelled: z.boolean() })
export type AttachCodeIntelligenceInput = z.infer<typeof attachCodeIntelligenceInputSchema>
export type AttachCodeIntelligenceResult = z.infer<typeof attachCodeIntelligenceResultSchema>
export type ReleaseCodeIntelligenceInput = z.infer<typeof releaseCodeIntelligenceInputSchema>
export type ReleaseCodeIntelligenceResult = z.infer<typeof releaseCodeIntelligenceResultSchema>
export type GetCodeIntelligenceStatusInput = z.infer<typeof getCodeIntelligenceStatusInputSchema>
export type GetCodeIntelligenceStatusResult = z.infer<typeof getCodeIntelligenceStatusResultSchema>
export type ReprobeCodeIntelligenceServerInput = z.infer<
  typeof reprobeCodeIntelligenceServerInputSchema
>
export type ReprobeCodeIntelligenceServerResult = z.infer<
  typeof reprobeCodeIntelligenceServerResultSchema
>
export type ConfigureCodeIntelligenceServerInput = z.infer<
  typeof configureCodeIntelligenceServerInputSchema
>
export type ConfigureCodeIntelligenceServerResult = z.infer<
  typeof configureCodeIntelligenceServerResultSchema
>
export type SelectCodeIntelligenceExecutableInput = z.infer<
  typeof selectCodeIntelligenceExecutableInputSchema
>
export type SelectCodeIntelligenceExecutableResult = z.infer<
  typeof selectCodeIntelligenceExecutableResultSchema
>
export type SyncCodeIntelligenceDocumentsInput = z.infer<
  typeof syncCodeIntelligenceDocumentsInputSchema
>
export type SyncCodeIntelligenceDocumentsResult = z.infer<
  typeof syncCodeIntelligenceDocumentsResultSchema
>
export type QueryCodeLocationsInput = z.infer<typeof queryCodeLocationsInputSchema>
export type QueryCodeLocationsResult = z.infer<typeof queryCodeLocationsResultSchema>
export type ReadCodeHoverInput = z.infer<typeof readCodeHoverInputSchema>
export type ReadCodeHoverResult = z.infer<typeof readCodeHoverResultSchema>
export type ReadCodeSymbolsInput = z.infer<typeof readCodeSymbolsInputSchema>
export type ReadCodeSymbolsResult = z.infer<typeof readCodeSymbolsResultSchema>
export type SearchWorkspaceTextInput = z.infer<typeof searchWorkspaceTextInputSchema>
export type SearchWorkspaceTextResult = z.infer<typeof searchWorkspaceTextResultSchema>
export type ReadCodeTargetInput = z.infer<typeof readCodeTargetInputSchema>
export type ReadCodeTargetResult = z.infer<typeof readCodeTargetResultSchema>
export type CancelCodeIntelligenceRequestInput = z.infer<
  typeof cancelCodeIntelligenceRequestInputSchema
>
export type CancelCodeIntelligenceRequestResult = z.infer<
  typeof cancelCodeIntelligenceRequestResultSchema
>
export type CodeBuiltinServerId = z.infer<typeof codeBuiltinServerIdSchema>
export type CodeServerAvailability = z.infer<typeof codeServerAvailabilitySchema>
export type CodeServerPhase = z.infer<typeof codeServerPhaseSchema>
export type CodePartialReason = z.infer<typeof codePartialReasonSchema>
export type CodeUnsupportedReason = z.infer<typeof codeUnsupportedReasonSchema>
export type CodeSourceKind = z.infer<typeof codeSourceKindSchema>
export type CodePosition = z.infer<typeof codePositionSchema>
export type CodeRange = z.infer<typeof codeRangeSchema>
export type CodeTarget = z.infer<typeof codeTargetSchema>
export type CodeSymbolItem = z.infer<typeof codeSymbolItemSchema>
export type WorkspaceTextSearchHit = z.infer<typeof workspaceTextSearchHitSchema>
export type CodeServerStatus = z.infer<typeof codeServerStatusSchema>
export type CustomCodeServer = z.infer<typeof customCodeServerSchema>
export type CodeIntelligenceSettings = z.infer<typeof codeIntelligenceSettingsSchema>
export type CodeIntelligenceChanged = z.infer<typeof codeIntelligenceChangedSchema>
