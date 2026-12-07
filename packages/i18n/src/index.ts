import type { SupportedUiLocale } from '@pact/contracts'

import type { LocaleCatalog } from './translator.js'

import { enConversationCatalog } from './catalogs/en/conversation.js'
import { enFoundationCatalog } from './catalogs/en/foundation.js'
import { enNativeCatalog } from './catalogs/en/native.js'
import { enSettingsShellCatalog } from './catalogs/en/settings-shell.js'
import { enWorkspaceCatalog } from './catalogs/en/workspace.js'
import { zhHansConversationCatalog } from './catalogs/zh-Hans/conversation.js'
import { zhHansFoundationCatalog } from './catalogs/zh-Hans/foundation.js'
import { zhHansNativeCatalog } from './catalogs/zh-Hans/native.js'
import { zhHansSettingsShellCatalog } from './catalogs/zh-Hans/settings-shell.js'
import { zhHansWorkspaceCatalog } from './catalogs/zh-Hans/workspace.js'
import { createFormatters, type LocaleFormatters } from './formatters.js'
import { createTranslator, type Translator } from './translator.js'

export {
  clearIntlFormatterCache,
  createFormatters,
  getCachedDateTimeFormat,
  getCachedListFormat,
  getCachedNumberFormat,
  getCachedPluralRules,
  getCachedRelativeTimeFormat,
  getIntlFormatterCacheSize,
  MAX_INTL_FORMATTER_CACHE_SIZE,
  type LocaleFormatters,
} from './formatters.js'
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
  extractMessagePlaceholders,
  isPluralMessage,
  type CatalogMessage,
  type FlatCatalog,
  type LocaleCatalog,
  type PluralFormKey,
  type PluralMessage,
  type TranslationParams,
  type TranslationParamValue,
  type Translator,
} from './translator.js'

export const enCatalog = {
  ...enFoundationCatalog,
  ...enSettingsShellCatalog,
  ...enWorkspaceCatalog,
  ...enConversationCatalog,
  ...enNativeCatalog,
} as const

export type PactCatalog = typeof enCatalog
export type PactCatalogKey = keyof PactCatalog

export const zhHansCatalog: LocaleCatalog<PactCatalog> = {
  ...zhHansFoundationCatalog,
  ...zhHansSettingsShellCatalog,
  ...zhHansWorkspaceCatalog,
  ...zhHansConversationCatalog,
  ...zhHansNativeCatalog,
}

export const BUNDLED_CATALOGS: Readonly<Record<SupportedUiLocale, LocaleCatalog<PactCatalog>>> = {
  en: enCatalog,
  'zh-Hans': zhHansCatalog,
}

export type AsyncLocaleCatalogLoader = () => Promise<LocaleCatalog<PactCatalog>>

const dynamicLocaleLoaders = new Map<string, AsyncLocaleCatalogLoader>()
const loadedDynamicCatalogs = new Map<string, LocaleCatalog<PactCatalog>>()

/**
 * Registers a lazy loader for future 3rd+ locales without altering initial synchronous delivery
 * of `en` and `zh-Hans`.
 */
export function registerLocaleCatalogLoader(
  locale: string,
  loader: AsyncLocaleCatalogLoader,
): () => void {
  dynamicLocaleLoaders.set(locale, loader)
  return () => {
    if (dynamicLocaleLoaders.get(locale) === loader) {
      dynamicLocaleLoaders.delete(locale)
      loadedDynamicCatalogs.delete(locale)
    }
  }
}

export function getBundledCatalog(locale: SupportedUiLocale): LocaleCatalog<PactCatalog> {
  return BUNDLED_CATALOGS[locale]
}

/**
 * Resolves a locale catalog synchronously for bundled locales (`en`, `zh-Hans`) and asynchronously
 * for any future registered lazy locale loader, falling back safely to `en`.
 */
export async function loadLocaleCatalog(locale: string): Promise<LocaleCatalog<PactCatalog>> {
  if (locale === 'en' || locale === 'zh-Hans') {
    return BUNDLED_CATALOGS[locale]
  }
  const cached = loadedDynamicCatalogs.get(locale)
  if (cached) return cached
  const loader = dynamicLocaleLoaders.get(locale)
  if (!loader) return enCatalog
  const loaded = await loader()
  loadedDynamicCatalogs.set(locale, loaded)
  return loaded
}

export interface I18nRuntime {
  readonly locale: SupportedUiLocale
  readonly t: Translator<LocaleCatalog<PactCatalog>>['t']
  readonly tKey: Translator<LocaleCatalog<PactCatalog>>['tKey']
  readonly has: Translator<LocaleCatalog<PactCatalog>>['has']
  readonly formatters: LocaleFormatters
}

export function createI18n(locale: SupportedUiLocale): I18nRuntime {
  const translator = createTranslator(locale, BUNDLED_CATALOGS[locale], enCatalog)
  const formatters = createFormatters(locale)
  return {
    locale,
    t: translator.t,
    tKey: translator.tKey,
    has: translator.has,
    formatters,
  }
}
