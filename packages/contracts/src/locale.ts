import { z } from 'zod'

export const SUPPORTED_UI_LOCALES = ['en', 'zh-Hans'] as const
export type SupportedUiLocale = (typeof SUPPORTED_UI_LOCALES)[number]

export const supportedUiLocaleSchema = z.enum(SUPPORTED_UI_LOCALES)

export const UI_LANGUAGE_NATIVE_LABELS: Readonly<Record<SupportedUiLocale, string>> = {
  en: 'English',
  'zh-Hans': '简体中文',
}

export const LOCALE_TAG_MIN_LENGTH = 2
export const LOCALE_TAG_MAX_LENGTH = 35
export const BCP47_LOCALE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$/u

export const localeTagSchema = z
  .string()
  .min(LOCALE_TAG_MIN_LENGTH)
  .max(LOCALE_TAG_MAX_LENGTH)
  .regex(BCP47_LOCALE_TAG_PATTERN, 'Use a valid BCP 47 language tag.')

export const localePreferenceSchema = z.union([z.literal('system'), localeTagSchema])
export type LocalePreference = z.infer<typeof localePreferenceSchema>

export const supportedLocalePreferenceSchema = z.union([
  z.literal('system'),
  supportedUiLocaleSchema,
])
export type SupportedLocalePreference = z.infer<typeof supportedLocalePreferenceSchema>

export const localeDirectionSchema = z.enum(['ltr', 'rtl'])
export type LocaleDirection = z.infer<typeof localeDirectionSchema>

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
