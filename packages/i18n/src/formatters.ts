import type { SupportedUiLocale } from '@pact/contracts'

import { getLocaleDescriptor } from './registry.js'

export const MAX_INTL_FORMATTER_CACHE_SIZE = 32

type CachedIntlFormatter =
  | Intl.DateTimeFormat
  | Intl.NumberFormat
  | Intl.RelativeTimeFormat
  | Intl.PluralRules
  | Intl.ListFormat

const intlCache = new Map<string, CachedIntlFormatter>()

function canonicalizeOptions(options: object | undefined): string {
  if (!options) return ''
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .toSorted(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return ''
  return JSON.stringify(entries)
}

function getOrCreateFormatter<T extends CachedIntlFormatter>(
  key: string,
  guard: (value: CachedIntlFormatter) => value is T,
  create: () => T,
): T {
  const existing = intlCache.get(key)
  if (existing !== undefined && guard(existing)) {
    // Refresh recency for LRU ordering.
    intlCache.delete(key)
    intlCache.set(key, existing)
    return existing
  }
  const created = create()
  if (intlCache.size >= MAX_INTL_FORMATTER_CACHE_SIZE) {
    const oldestKey = intlCache.keys().next().value
    if (oldestKey !== undefined) {
      intlCache.delete(oldestKey)
    }
  }
  intlCache.set(key, created)
  return created
}

export function getIntlFormatterCacheSize(): number {
  return intlCache.size
}

export function clearIntlFormatterCache(): void {
  intlCache.clear()
}

export function getCachedPluralRules(locale: SupportedUiLocale): Intl.PluralRules {
  const intlLocale = getLocaleDescriptor(locale).intlLocale
  return getOrCreateFormatter(
    `plural:${intlLocale}`,
    (value): value is Intl.PluralRules => value instanceof Intl.PluralRules,
    () => new Intl.PluralRules(intlLocale),
  )
}

export function getCachedNumberFormat(
  locale: SupportedUiLocale,
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const intlLocale = getLocaleDescriptor(locale).intlLocale
  const key = `number:${intlLocale}:${canonicalizeOptions(options)}`
  return getOrCreateFormatter(
    key,
    (value): value is Intl.NumberFormat => value instanceof Intl.NumberFormat,
    () => new Intl.NumberFormat(intlLocale, options),
  )
}

export function getCachedDateTimeFormat(
  locale: SupportedUiLocale,
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const intlLocale = getLocaleDescriptor(locale).intlLocale
  const key = `datetime:${intlLocale}:${canonicalizeOptions(options)}`
  return getOrCreateFormatter(
    key,
    (value): value is Intl.DateTimeFormat => value instanceof Intl.DateTimeFormat,
    () => new Intl.DateTimeFormat(intlLocale, options),
  )
}

export function getCachedRelativeTimeFormat(
  locale: SupportedUiLocale,
  options?: Intl.RelativeTimeFormatOptions,
): Intl.RelativeTimeFormat {
  const intlLocale = getLocaleDescriptor(locale).intlLocale
  const key = `relative:${intlLocale}:${canonicalizeOptions(options)}`
  return getOrCreateFormatter(
    key,
    (value): value is Intl.RelativeTimeFormat => value instanceof Intl.RelativeTimeFormat,
    () => new Intl.RelativeTimeFormat(intlLocale, options),
  )
}

export function getCachedListFormat(
  locale: SupportedUiLocale,
  options?: Intl.ListFormatOptions,
): Intl.ListFormat {
  const intlLocale = getLocaleDescriptor(locale).intlLocale
  const key = `list:${intlLocale}:${canonicalizeOptions(options)}`
  return getOrCreateFormatter(
    key,
    (value): value is Intl.ListFormat => value instanceof Intl.ListFormat,
    () => new Intl.ListFormat(intlLocale, options),
  )
}

function toDate(value: Date | number | string): Date {
  return value instanceof Date ? value : new Date(value)
}

export interface LocaleFormatters {
  readonly locale: SupportedUiLocale
  formatDate(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string
  formatTime(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string
  formatDateTime(value: Date | number | string, options?: Intl.DateTimeFormatOptions): string
  formatDateTimeParts(
    value: Date | number | string,
    options?: Intl.DateTimeFormatOptions,
  ): Intl.DateTimeFormatPart[]
  formatNumber(value: number, options?: Intl.NumberFormatOptions): string
  formatRelativeTime(
    value: number,
    unit: Intl.RelativeTimeFormatUnit,
    options?: Intl.RelativeTimeFormatOptions,
  ): string
  formatList(items: readonly string[], options?: Intl.ListFormatOptions): string
  selectPlural(count: number): Intl.LDMLPluralRule
}

export function createFormatters(locale: SupportedUiLocale): LocaleFormatters {
  return {
    locale,
    formatDate(value, options = { dateStyle: 'medium' }): string {
      return getCachedDateTimeFormat(locale, options).format(toDate(value))
    },
    formatTime(value, options = { hour: '2-digit', minute: '2-digit' }): string {
      return getCachedDateTimeFormat(locale, options).format(toDate(value))
    },
    formatDateTime(
      value,
      options = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
    ): string {
      return getCachedDateTimeFormat(locale, options).format(toDate(value))
    },
    formatDateTimeParts(value, options): Intl.DateTimeFormatPart[] {
      return getCachedDateTimeFormat(locale, options).formatToParts(toDate(value))
    },
    formatNumber(value, options): string {
      return getCachedNumberFormat(locale, options).format(value)
    },
    formatRelativeTime(value, unit, options): string {
      return getCachedRelativeTimeFormat(locale, options).format(value, unit)
    },
    formatList(items, options): string {
      return getCachedListFormat(locale, options).format(items)
    },
    selectPlural(count): Intl.LDMLPluralRule {
      return getCachedPluralRules(locale).select(count)
    },
  }
}
