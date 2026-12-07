import type { SupportedUiLocale } from '@pact/contracts'

import type { LocaleCatalog } from './translator.js'

import { enNativeCatalog, type NativeCatalog, type NativeCatalogKey } from './catalogs/en/native.js'
import { zhHansNativeCatalog } from './catalogs/zh-Hans/native.js'
import { createTranslator, type Translator } from './translator.js'

export {
  getLocaleDescriptor,
  getLocaleDirection,
  isSupportedUiLocale,
  LOCALE_DESCRIPTORS,
  matchSupportedUiLocale,
  normalizeLocaleTag,
  normalizeStoredLocalePreference,
  resolveLocale,
  resolveSystemLocale,
  type LocaleDescriptor,
  type ResolvedLocaleState,
} from './registry.js'
export {
  createTranslator,
  type CatalogMessage,
  type FlatCatalog,
  type LocaleCatalog,
  type PluralFormKey,
  type PluralMessage,
  type TranslationParams,
  type TranslationParamValue,
  type Translator,
} from './translator.js'
export type { NativeCatalog, NativeCatalogKey }

export const NATIVE_CATALOGS: Readonly<Record<SupportedUiLocale, LocaleCatalog<NativeCatalog>>> = {
  en: enNativeCatalog,
  'zh-Hans': zhHansNativeCatalog,
}

export function getNativeCatalog(locale: SupportedUiLocale): LocaleCatalog<NativeCatalog> {
  return NATIVE_CATALOGS[locale]
}

export function createNativeTranslator(
  locale: SupportedUiLocale,
): Translator<LocaleCatalog<NativeCatalog>> {
  return createTranslator(locale, NATIVE_CATALOGS[locale], enNativeCatalog)
}
