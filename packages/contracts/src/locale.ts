import { z } from 'zod'

import {
  BCP47_LOCALE_TAG_PATTERN,
  LOCALE_TAG_MAX_LENGTH,
  LOCALE_TAG_MIN_LENGTH,
  SUPPORTED_UI_LOCALES,
  UI_LANGUAGE_NATIVE_LABELS,
  type LocaleDirection,
  type LocalePreference,
  type SupportedUiLocale,
} from './locale-constants.js'

export {
  BCP47_LOCALE_TAG_PATTERN,
  LOCALE_TAG_MAX_LENGTH,
  LOCALE_TAG_MIN_LENGTH,
  SUPPORTED_UI_LOCALES,
  UI_LANGUAGE_NATIVE_LABELS,
  type LocaleDirection,
  type LocalePreference,
  type SupportedUiLocale,
}

export const supportedUiLocaleSchema = z.enum(SUPPORTED_UI_LOCALES)

export const localeTagSchema = z
  .string()
  .min(LOCALE_TAG_MIN_LENGTH)
  .max(LOCALE_TAG_MAX_LENGTH)
  .regex(BCP47_LOCALE_TAG_PATTERN, 'Use a valid BCP 47 language tag.')

export const localePreferenceSchema = z.union([z.literal('system'), localeTagSchema])

export const supportedLocalePreferenceSchema = z.union([
  z.literal('system'),
  supportedUiLocaleSchema,
])
export type SupportedLocalePreference = z.infer<typeof supportedLocalePreferenceSchema>

export const localeDirectionSchema = z.enum(['ltr', 'rtl'])

export const localeSettingsSchema = z.strictObject({
  preference: localePreferenceSchema,
  revision: z.number().int().nonnegative(),
})
export type LocaleSettings = z.infer<typeof localeSettingsSchema>

export const localeEffectiveSettingsSchema = z.strictObject({
  locale: supportedUiLocaleSchema,
  systemLocale: supportedUiLocaleSchema,
  direction: localeDirectionSchema,
  revision: z.number().int().nonnegative(),
})
export type LocaleEffectiveSettings = z.infer<typeof localeEffectiveSettingsSchema>

export const localeSnapshotSchema = z.strictObject({
  requested: localeSettingsSchema,
  effective: localeEffectiveSettingsSchema,
})
export type LocaleSnapshot = z.infer<typeof localeSnapshotSchema>

export const localeUpdateInputSchema = z.strictObject({
  preference: supportedLocalePreferenceSchema,
})
export type LocaleUpdateInput = z.infer<typeof localeUpdateInputSchema>

export const ERROR_MESSAGE_KEY_MAX_CHARS = 96
export const ERROR_MESSAGE_PARAM_MAX_KEYS = 8
export const ERROR_MESSAGE_PARAM_VALUE_MAX_CHARS = 256

export const errorMessageKeySchema = z
  .string()
  .min(1)
  .max(ERROR_MESSAGE_KEY_MAX_CHARS)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u, 'Use a structured lowercase translation key.')

export const nativeContextBusyMessageKey = 'conversation.native.context_busy'
export const agentCapacityMessageKeys = {
  execution: 'conversation.capacity.execution',
  adapter: 'conversation.capacity.adapter',
  provider: 'conversation.capacity.provider',
} as const satisfies Record<string, z.infer<typeof errorMessageKeySchema>>

export const errorMessageParamValueSchema = z.union([
  z.string().max(ERROR_MESSAGE_PARAM_VALUE_MAX_CHARS),
  z.number().finite(),
  z.boolean(),
])
export type ErrorMessageParamValue = z.infer<typeof errorMessageParamValueSchema>

export const errorMessageParamsSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z][A-Za-z0-9_]*$/u),
    errorMessageParamValueSchema,
  )
  .refine(
    (record) => Object.keys(record).length <= ERROR_MESSAGE_PARAM_MAX_KEYS,
    `At most ${ERROR_MESSAGE_PARAM_MAX_KEYS} message parameters are allowed.`,
  )
export type ErrorMessageParams = z.infer<typeof errorMessageParamsSchema>

export const titlePlaceholderKindSchema = z.enum(['session', 'side_chat'])
export type TitlePlaceholderKind = z.infer<typeof titlePlaceholderKindSchema>

export const DEFAULT_SESSION_TITLE = 'New session'
export const DEFAULT_SIDE_CHAT_TITLE = 'New side chat'
