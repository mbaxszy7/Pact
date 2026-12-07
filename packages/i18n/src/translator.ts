import type { SupportedUiLocale } from '@pact/contracts'

import { getCachedNumberFormat, getCachedPluralRules } from './formatters.js'

export type PluralFormKey = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'

export type PluralMessage = {
  readonly other: string
} & Partial<Readonly<Record<Exclude<PluralFormKey, 'other'>, string>>>

export type CatalogMessage = string | PluralMessage

export type FlatCatalog = Readonly<Record<string, CatalogMessage>>

/**
 * Enforces compile-time key and message-shape parity between the canonical `en` catalog
 * and every translated locale catalog.
 */
export type LocaleCatalog<Canonical extends FlatCatalog> = {
  readonly [Key in keyof Canonical]: Canonical[Key] extends string ? string : PluralMessage
}

export type TranslationParamValue = string | number | boolean
export type TranslationParams = Readonly<Record<string, TranslationParamValue>>

const PLACEHOLDER_PATTERN = /\{([A-Za-z][A-Za-z0-9_]*)\}/gu

export function isPluralMessage(value: CatalogMessage): value is PluralMessage {
  return typeof value === 'object' && value !== null && typeof value.other === 'string'
}

export function extractMessagePlaceholders(template: string): Set<string> {
  const names = new Set<string>()
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const name = match[1]
    if (name) names.add(name)
  }
  return names
}

function resolvePluralTemplate(
  locale: SupportedUiLocale,
  message: PluralMessage,
  params?: TranslationParams,
): string {
  const rawCount = params?.['count']
  if (typeof rawCount === 'number' && Number.isFinite(rawCount)) {
    if (rawCount === 0 && message.zero !== undefined) {
      return message.zero
    }
    const category = getCachedPluralRules(locale).select(rawCount)
    const selected = message[category]
    if (selected !== undefined) {
      return selected
    }
  }
  return message.other
}

function interpolateTemplate(
  locale: SupportedUiLocale,
  template: string,
  params?: TranslationParams,
): string {
  if (!params) return template
  return template.replaceAll(PLACEHOLDER_PATTERN, (fullMatch, key: string) => {
    const value = params[key]
    if (value === undefined) return fullMatch
    if (typeof value === 'string') {
      // Technical identifiers (PIDs, ports, line numbers, revisions) passed as strings stay verbatim.
      return value
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? getCachedNumberFormat(locale).format(value) : String(value)
    }
    return String(value)
  })
}

export interface Translator<Catalog extends FlatCatalog> {
  readonly locale: SupportedUiLocale
  readonly t: (key: keyof Catalog & string, params?: TranslationParams) => string
  readonly tKey: (key: string, params?: TranslationParams) => string | undefined
  readonly has: (key: string) => boolean
}

export function createTranslator<Catalog extends FlatCatalog>(
  locale: SupportedUiLocale,
  catalog: Catalog,
  fallbackCatalog?: Catalog,
): Translator<Catalog> {
  const resolveEntry = (key: string): CatalogMessage | undefined => {
    if (Object.hasOwn(catalog, key)) {
      return catalog[key]
    }
    if (fallbackCatalog && Object.hasOwn(fallbackCatalog, key)) {
      return fallbackCatalog[key]
    }
    return undefined
  }

  const formatEntry = (entry: CatalogMessage, params?: TranslationParams): string => {
    const template = isPluralMessage(entry) ? resolvePluralTemplate(locale, entry, params) : entry
    return interpolateTemplate(locale, template, params)
  }

  return {
    locale,
    t: (key, params): string => {
      const entry = resolveEntry(key)
      if (entry === undefined) return key
      return formatEntry(entry, params)
    },
    tKey: (key, params): string | undefined => {
      const entry = resolveEntry(key)
      if (entry === undefined) return undefined
      return formatEntry(entry, params)
    },
    has: (key): boolean => resolveEntry(key) !== undefined,
  }
}
