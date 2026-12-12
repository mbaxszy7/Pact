import { z } from 'zod'

import { collaborationDocumentSchema } from './collaboration-documents.js'

const uuid = z.string().uuid()

/** Exact confirmed user data; never a command, route or permission grant. */
export const userClarificationValueSchema = z.strictObject({
  question: z.string().min(1).max(512),
  answer: z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => Boolean(value.trim())),
})
export const userClarificationSchema = userClarificationValueSchema
  .extend({ fieldId: uuid, document: collaborationDocumentSchema })
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 12 * 1024,
    'The confirmed user clarification exceeds its projection budget.',
  )
export type UserClarification = z.infer<typeof userClarificationSchema>

/** An explicit current-user declaration, never inferred from prose or an Agent suggestion. */
export const userInformationDeclarationSchema = z
  .strictObject({
    version: z.literal('user-information-v1'),
    id: uuid,
    kind: z.enum(['user_supplied_value', 'user_reserved_choice']),
    question: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => Boolean(value.trim())),
    input: z.enum(['text', 'single']),
    options: z
      .array(
        z.strictObject({
          id: uuid,
          label: z
            .string()
            .min(1)
            .max(160)
            .refine((value) => Boolean(value.trim())),
        }),
      )
      .max(6),
    state: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('unanswered') }),
      z.strictObject({
        status: z.literal('answered'),
        value: z
          .string()
          .min(1)
          .max(1024)
          .refine((value) => Boolean(value.trim())),
      }),
    ]),
  })
  .superRefine((value, context) => {
    const state = value.state
    if (
      (value.input === 'text' && value.options.length !== 0) ||
      (value.input === 'single' && value.options.length < 2) ||
      new Set(value.options.map((option) => option.id)).size !== value.options.length ||
      new Set(value.options.map((option) => option.label)).size !== value.options.length ||
      (state.status === 'answered' &&
        value.input === 'single' &&
        !value.options.some((option) => option.id === state.value))
    )
      context.addIssue({
        code: 'custom',
        message: 'Provide one valid user-owned information field and answer.',
      })
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 4096)
      context.addIssue({
        code: 'custom',
        message: 'The declared information exceeds its 4 KiB budget.',
      })
  })
export type UserInformationDeclaration = z.infer<typeof userInformationDeclarationSchema>
