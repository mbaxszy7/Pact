import type { SupportedUiLocale } from '@pact/contracts'

import type { LocaleCatalog } from './translator.js'

import { enConversationCatalog } from './catalogs/en/conversation.js'
import { enFoundationCatalog } from './catalogs/en/foundation.js'
import { enSettingsShellCatalog } from './catalogs/en/settings-shell.js'
import { enShortcutsCatalog } from './catalogs/en/shortcuts.js'
import { enWorkspaceCatalog } from './catalogs/en/workspace.js'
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

export const enRendererCatalog = {
  ...enFoundationCatalog,
  ...enSettingsShellCatalog,
  ...enShortcutsCatalog,
  ...enWorkspaceCatalog,
  ...enConversationCatalog,
} as const

export type PactRendererCatalog = typeof enRendererCatalog
export type PactRendererCatalogKey = keyof PactRendererCatalog

export interface RendererI18nRuntime {
  readonly locale: SupportedUiLocale
  readonly t: Translator<LocaleCatalog<PactRendererCatalog>>['t']
  readonly tKey: Translator<LocaleCatalog<PactRendererCatalog>>['tKey']
  readonly has: Translator<LocaleCatalog<PactRendererCatalog>>['has']
  readonly formatters: LocaleFormatters
}

const loadedCatalogs: Partial<Record<SupportedUiLocale, LocaleCatalog<PactRendererCatalog>>> = {
  en: enRendererCatalog,
}
let zhHansLoadPromise: Promise<LocaleCatalog<PactRendererCatalog>> | undefined

export function isLocaleCatalogLoaded(locale: SupportedUiLocale): boolean {
  return loadedCatalogs[locale] !== undefined
}

export async function preloadLocaleCatalog(
  locale: SupportedUiLocale,
): Promise<LocaleCatalog<PactRendererCatalog>> {
  const existing = loadedCatalogs[locale]
  if (existing) return existing
  if (locale === 'zh-Hans') {
    zhHansLoadPromise ??= import('./zh-hans-catalog.js')
      .then((mod) => {
        loadedCatalogs['zh-Hans'] = mod.zhHansRendererCatalog
        return mod.zhHansRendererCatalog
      })
      .catch((error) => {
        zhHansLoadPromise = undefined
        throw error
      })
    return zhHansLoadPromise
  }
  return enRendererCatalog
}

export function createI18n(locale: SupportedUiLocale): RendererI18nRuntime {
  const catalog = loadedCatalogs[locale] ?? enRendererCatalog
  const translator = createTranslator(locale, catalog, enRendererCatalog)
  const formatters = createFormatters(locale)
  return {
    locale,
    t: translator.t,
    tKey: translator.tKey,
    has: translator.has,
    formatters,
  }
}
