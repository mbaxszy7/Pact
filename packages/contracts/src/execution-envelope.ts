import { z } from 'zod'

import { commentAnchorSchema } from './anchored-comments.js'
import {
  collaborationDocumentSchema,
  collaborationInputBatchReferenceSchema,
} from './collaboration-documents.js'
import { collaborationTaskSchema, collaborationTurnAuthorizationSchema } from './collaboration.js'
import { conversationAttachmentSnapshotsSchema } from './conversation-mentions.js'
import { conversationImagesSchema } from './images.js'
import { userClarificationSchema } from './prepared-input.js'
import { originCrossSessionSchema, SESSION_CONTROL_MAX_HOP_DEPTH } from './session-control.js'
import {
  frozenSkillInvocationSchema,
  frozenUniversalSkillInvocationSchema,
  availablePactSkillsSchema,
  nativeSkillSchema,
} from './skills.js'
import { terminalAttachmentSnapshotsSchema } from './terminal.js'
import {
  WORKSPACE_STATE_SYNC_MAX_EVENTS,
  workspaceStateSyncEventSchema,
} from './workspace-changes.js'

/** Capture limit closes automatic replay eligibility, never the original user content. */
export const FROZEN_EXECUTION_INPUT_BYTES = 8 * 1024 * 1024
export const FROZEN_EXECUTION_INPUT_ITEMS = 4096
const id = z.string().uuid()
const comments = z
  .array(z.strictObject({ id, body: z.string(), anchor: commentAnchorSchema }))
  .max(FROZEN_EXECUTION_INPUT_ITEMS)
const textMessage = z.strictObject({
  id,
  content: z.string(),
  images: conversationImagesSchema.optional(),
})
export const handoffCrossSessionOriginSchema = z
  .strictObject({
    kind: originCrossSessionSchema.shape.kind,
    cutoffId: id.optional(),
    sourceSessionId: id,
    hopDepth: z.number().int().min(1).max(SESSION_CONTROL_MAX_HOP_DEPTH),
  })
  .refine((origin) => (origin.kind === 'side_chat' ? !!origin.cutoffId : !('cutoffId' in origin)))
export type HandoffCrossSessionOrigin = z.infer<typeof handoffCrossSessionOriginSchema>
const basisMessage = textMessage.extend({
  document: collaborationDocumentSchema.optional(),
  inputBatchRef: collaborationInputBatchReferenceSchema.optional(),
  terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
  conversationAttachments: conversationAttachmentSnapshotsSchema.optional(),
  comments,
})

/** No executable handles, native paths or reusable runtime grants can enter this immutable input. */
export const frozenExecutionEnvelopeSchema = z
  .strictObject({
    version: z.literal('pact-agent-prompt-v1'),
    sessionId: id,
    clarificationAnswer: collaborationDocumentSchema.optional(),
    userClarification: userClarificationSchema.optional(),
    requestSessionTitle: z.literal(true).optional(),
    targetAgentId: z.enum(['codex', 'claude', 'agy']).optional(),
    collaboration: collaborationTaskSchema.optional(),
    collaborationAuthorization: collaborationTurnAuthorizationSchema.optional(),
    inputBatchRef: collaborationInputBatchReferenceSchema.optional(),
    requiredInputScopeRef: collaborationDocumentSchema.optional(),
    handoffSourceRefs: z
      .array(collaborationDocumentSchema)
      .max(FROZEN_EXECUTION_INPUT_ITEMS)
      .optional(),
    availablePactSkills: availablePactSkillsSchema.optional(),
    universalSkillInvocation: frozenUniversalSkillInvocationSchema.optional(),
    skillInvocation: frozenSkillInvocationSchema
      .safeExtend({
        bindings: z.array(nativeSkillSchema).max(FROZEN_EXECUTION_INPUT_ITEMS * 2),
      })
      .optional(),
    message: textMessage,
    comments,
    originCrossSession: originCrossSessionSchema.optional(),
    terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
    conversationAttachments: conversationAttachmentSnapshotsSchema.optional(),
    sessionWorktreeBranch: z.string().nullable().optional(),
    handoffContext: z
      .array(
        z.strictObject({
          inputBatchRef: collaborationInputBatchReferenceSchema.optional(),
          document: collaborationDocumentSchema.optional(),
          messageId: id,
          speaker: z.enum(['user', 'cross_session_peer', 'codex', 'claude', 'agy']),
          originCrossSession: handoffCrossSessionOriginSchema.optional(),
          content: z.string(),
          images: conversationImagesSchema.optional(),
          terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
          conversationAttachments: conversationAttachmentSnapshotsSchema.optional(),
          comments,
        }),
      )
      .max(FROZEN_EXECUTION_INPUT_ITEMS)
      .optional(),
    handoffImages: z
      .array(
        z.strictObject({
          messageId: id,
          images: conversationImagesSchema,
        }),
      )
      .max(FROZEN_EXECUTION_INPUT_ITEMS)
      .optional(),
    handoffSpine: z
      .array(
        z.strictObject({
          messageId: id,
          sequence: z.number().int().nonnegative(),
          speaker: z.string().min(1).max(64),
          originCrossSession: handoffCrossSessionOriginSchema.optional(),
          chars: z.number().int().nonnegative(),
          preview: z.string().max(1024),
        }),
      )
      .max(128)
      .optional(),
    /**
     * Explicit empty array (`[]`) records a newly captured empty peer workspace change ledger;
     * `undefined` indicates a non-handoff turn or legacy pre-upgrade snapshot without ledger capture.
     */
    peerWorkspaceChanges: z
      .array(
        z.strictObject({
          runId: id,
          agentId: z.enum(['codex', 'claude', 'agy']),
          sequence: z.number().int().nonnegative().optional(),
          truncatedFileCount: z.number().int().positive().optional(),
          files: z
            .array(
              z.strictObject({
                path: z.string().min(1).max(4096),
                kind: z.string().min(1).max(64),
                additions: z.number().int().nonnegative().nullable(),
                deletions: z.number().int().nonnegative().nullable(),
              }),
            )
            .max(FROZEN_EXECUTION_INPUT_ITEMS),
        }),
      )
      .max(64)
      .optional(),
    /** Bounded workspace transitions and file mutations awaiting native acknowledgement. */
    workspaceStateEvents: z
      .array(workspaceStateSyncEventSchema)
      .max(WORKSPACE_STATE_SYNC_MAX_EVENTS)
      .optional(),
    planSummary: z
      .strictObject({
        version: z.number().int().nonnegative(),
        stage: z.string().min(1).max(64),
        reviewVerdict: z.string().min(1).max(64).optional(),
        excerpt: z.string().max(4096).optional(),
      })
      .optional(),
    rebuiltContext: z
      .array(
        z.strictObject({
          inputBatchRef: collaborationInputBatchReferenceSchema.optional(),
          document: collaborationDocumentSchema.optional(),
          message: textMessage.extend({
            role: z.enum(['user', 'assistant', 'system']),
            terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
            conversationAttachments: conversationAttachmentSnapshotsSchema.optional(),
            originCrossSession: handoffCrossSessionOriginSchema.optional(),
          }),
          comments,
        }),
      )
      .max(FROZEN_EXECUTION_INPUT_ITEMS)
      .optional(),
    collaborationBasis: z
      .strictObject({
        report: basisMessage.optional(),
        original: basisMessage.optional(),
        latest: basisMessage.optional(),
      })
      .optional(),
  })
  .refine(
    (value) =>
      !value.userClarification ||
      Boolean(
        value.clarificationAnswer &&
        value.userClarification.document.id === value.clarificationAnswer.id &&
        value.userClarification.document.sha256 === value.clarificationAnswer.sha256 &&
        value.userClarification.document.bytes === value.clarificationAnswer.bytes &&
        value.userClarification.document.chars === value.clarificationAnswer.chars,
      ),
    'The user clarification must match its frozen answer source.',
  )
export type FrozenExecutionEnvelope = z.infer<typeof frozenExecutionEnvelopeSchema>
