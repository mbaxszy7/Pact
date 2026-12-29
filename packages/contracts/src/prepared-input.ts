import { z } from 'zod'

import { collaborationDocumentSchema } from './collaboration-documents.js'
import { jsonUtf8WithinBytes } from './utf8.js'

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
    (value) => jsonUtf8WithinBytes(value, 12 * 1024),
    'The confirmed user clarification exceeds its projection budget.',
  )
export type UserClarification = z.infer<typeof userClarificationSchema>
