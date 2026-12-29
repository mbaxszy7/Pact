export const SUPPORTED_UI_LOCALES = ['en', 'zh-Hans'] as const
export type SupportedUiLocale = (typeof SUPPORTED_UI_LOCALES)[number]

export const UI_LANGUAGE_NATIVE_LABELS: Readonly<Record<SupportedUiLocale, string>> = {
  en: 'English',
  'zh-Hans': '简体中文',
}

export const LOCALE_TAG_MIN_LENGTH = 2
export const LOCALE_TAG_MAX_LENGTH = 35
export const BCP47_LOCALE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,4}$/u

export type LocaleDirection = 'ltr' | 'rtl'
export type LocalePreference = string
