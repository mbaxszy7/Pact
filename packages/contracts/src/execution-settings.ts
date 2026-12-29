import { z } from 'zod'

import { collaborationDocumentSchema } from './collaboration-documents.js'
import { utf8ByteLength } from './utf8.js'

export const agentSpeedSchema = z.enum(['native', 'standard', 'fast'])
export type AgentSpeed = z.infer<typeof agentSpeedSchema>
export const sessionPermissionModeSchema = z.enum(['native', 'ask', 'auto', 'full'])
export type SessionPermissionMode = z.infer<typeof sessionPermissionModeSchema>

export const leadSwitchBlockReasonSchema = z.enum([
  'active_lead_run',
  'queued_lead_work',
  'pending_permission_or_recovery',
  'active_native_rebuild',
  'active_collaboration_workflow',
])
export type LeadSwitchBlockReason = z.infer<typeof leadSwitchBlockReasonSchema>

export const sessionLeadModelSaveInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    expectedRevision: z.number().int().positive().optional(),
    model: z.string().trim().min(1).max(160).nullable(),
    effort: z.string().trim().min(1).max(80).nullable(),
  })
  .refine((input) => input.model !== null || input.effort === null, {
    message: 'A concrete effort requires a concrete model.',
    path: ['effort'],
  })
export type SessionLeadModelSaveInput = z.infer<typeof sessionLeadModelSaveInputSchema>

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const nativeId = z.string().min(1).max(1024)
export const runRequestedExecutionSettingsSchema = z.strictObject({
  provider: z.enum(['codex', 'claude', 'agy']),
  model: z.string().min(1).max(160).nullable(),
  effort: z.string().min(1).max(80).nullable(),
  speed: agentSpeedSchema,
  permissionMode: sessionPermissionModeSchema,
})
export type RunRequestedExecutionSettings = z.infer<typeof runRequestedExecutionSettingsSchema>

/** A missing receipt is unknown; known-null effort must never become a guessed default. */
export const runEffectiveExecutionSettingsSchema = z
  .strictObject({
    version: z.literal(1),
    provider: z.enum(['codex', 'claude', 'agy']),
    model: z.string().min(1).max(160),
    effort: z.strictObject({ known: z.literal(true), value: z.string().min(1).max(80).nullable() }),
    speed: agentSpeedSchema,
    permissionMode: sessionPermissionModeSchema,
    configurationSha256: digest,
    provenance: z.enum([
      'codex_thread_configuration',
      'claude_applied_settings',
      'agy_applied_settings',
    ]),
  })
  .refine(
    (value) =>
      value.provenance ===
        (value.provider === 'codex'
          ? 'codex_thread_configuration'
          : value.provider === 'claude'
            ? 'claude_applied_settings'
            : 'agy_applied_settings') &&
      (value.provider === 'agy' ? value.speed === 'native' : value.speed !== 'native'),
  )
export type RunEffectiveExecutionSettings = z.infer<typeof runEffectiveExecutionSettingsSchema>

export const confirmedUnsentBoundarySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host_before_root_start') }),
  z.strictObject({
    kind: z.literal('codex_root_frame_not_written'),
    requestId: z.number().int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal('claude_root_not_yielded') }),
  z.strictObject({
    kind: z.literal('agy_root_frame_not_written'),
    requestId: z.union([z.number().int().nonnegative(), z.string().min(1).max(256)]).optional(),
  }),
])
export type ConfirmedUnsentBoundary = z.infer<typeof confirmedUnsentBoundarySchema>

export function unsentBoundaryMatchesProvider(
  provider: 'claude' | 'codex' | 'agy',
  boundaryKind: ConfirmedUnsentBoundary['kind'],
): boolean {
  if (boundaryKind === 'host_before_root_start') return true
  if (provider === 'claude') return boundaryKind === 'claude_root_not_yielded'
  if (provider === 'codex') return boundaryKind === 'codex_root_frame_not_written'
  return boundaryKind === 'agy_root_frame_not_written'
}
export const confirmedUnsentProofSchema = z
  .strictObject({
    version: z.literal(1),
    runId: z.string().uuid(),
    bindingGeneration: z.number().int().positive(),
    nativeGeneration: z.string().uuid(),
    executorId: nativeId,
    nativeSessionId: nativeId,
    inputSha256: digest,
    effectiveSettingsSha256: digest,
    boundary: confirmedUnsentBoundarySchema,
  })
  .refine((value) => utf8ByteLength(JSON.stringify(value)) < 4096)
export type ConfirmedUnsentProof = z.infer<typeof confirmedUnsentProofSchema>

export const frozenExecutionInputSchema = z
  .strictObject({
    version: z.literal(1),
    runId: z.string().uuid(),
    document: collaborationDocumentSchema,
    inputSha256: digest,
  })
  .refine((value) => value.document.sha256 === value.inputSha256)
export type FrozenExecutionInput = z.infer<typeof frozenExecutionInputSchema>
