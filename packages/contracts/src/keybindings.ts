import { z } from 'zod'

import {
  isValidKeybindingChord,
  KEYBINDING_ACTION_IDS,
  MAX_KEYBINDING_CHORD_LENGTH,
  MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES,
} from './keybindings-chord.js'
import { jsonUtf8WithinBytes } from './utf8.js'

export * from './keybindings-chord.js'

export const keybindingActionIdSchema = z.enum(KEYBINDING_ACTION_IDS)
export const terminalShortcutPolicySchema = z.enum(['pact-first', 'terminal-first'])

export const keybindingOverrideValueSchema = z
  .string()
  .min(1)
  .max(MAX_KEYBINDING_CHORD_LENGTH)
  .nullable()
export const keybindingsOverridesSchema = z
  .partialRecord(keybindingActionIdSchema, keybindingOverrideValueSchema)
  .superRefine((overrides, ctx) => {
    for (const actionId of KEYBINDING_ACTION_IDS) {
      const value = overrides[actionId]
      if (value !== undefined && value !== null && !isValidKeybindingChord(value, actionId)) {
        ctx.addIssue({ code: 'custom', path: [actionId], message: 'Invalid keyboard shortcut.' })
      }
    }
  })

export const keybindingsSettingsSchema = z
  .strictObject({
    revision: z.number().int().nonnegative(),
    terminalShortcutPolicy: terminalShortcutPolicySchema,
    overrides: keybindingsOverridesSchema,
  })
  .refine((v) => jsonUtf8WithinBytes(v, MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES), {
    message: 'Keybindings settings exceed wire budget.',
  })

export const keybindingsSettingsUpdateSchema = z
  .strictObject({
    expectedRevision: z.number().int().nonnegative(),
    terminalShortcutPolicy: terminalShortcutPolicySchema.optional(),
    // A supplied map replaces every override. Missing actions inherit defaults, null disables.
    overrides: keybindingsOverridesSchema.optional(),
  })
  .refine((v) => v.terminalShortcutPolicy !== undefined || v.overrides !== undefined, {
    message: 'At least one keybinding setting field must be provided.',
  })
  .refine((v) => jsonUtf8WithinBytes(v, MAX_KEYBINDINGS_SETTINGS_UTF8_BYTES), {
    message: 'Keybindings settings update exceeds wire budget.',
  })

export const openSettingsPageTargetSchema = z.enum(['appearance', 'shortcuts'])
export const openSettingsRequestSchema = z.strictObject({
  page: openSettingsPageTargetSchema.optional(),
})
export type OpenSettingsRequest = z.infer<typeof openSettingsRequestSchema>
