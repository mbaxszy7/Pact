import {
  BCP47_LOCALE_TAG_PATTERN,
  LOCALE_TAG_MAX_LENGTH,
  LOCALE_TAG_MIN_LENGTH,
  SUPPORTED_UI_LOCALES,
  UI_LANGUAGE_NATIVE_LABELS,
  type LocaleDirection,
  type LocalePreference,
  type SupportedUiLocale,
} from '@pact/contracts/locale-constants'

export interface LocaleDescriptor {
  readonly id: SupportedUiLocale
  readonly nativeLabel: string
  readonly direction: LocaleDirection
  readonly intlLocale: string
}

export const LOCALE_DESCRIPTORS: Readonly<Record<SupportedUiLocale, LocaleDescriptor>> = {
  en: {
    id: 'en',
    nativeLabel: UI_LANGUAGE_NATIVE_LABELS.en,
    direction: 'ltr',
    intlLocale: 'en',
  },
  'zh-Hans': {
    id: 'zh-Hans',
    nativeLabel: UI_LANGUAGE_NATIVE_LABELS['zh-Hans'],
    direction: 'ltr',
    intlLocale: 'zh-Hans',
  },
}

export function getLocaleDescriptor(locale: SupportedUiLocale): LocaleDescriptor {
  return LOCALE_DESCRIPTORS[locale]
}

export function getLocaleDirection(locale: SupportedUiLocale): LocaleDirection {
  return LOCALE_DESCRIPTORS[locale].direction
}

export function isSupportedUiLocale(value: string): value is SupportedUiLocale {
  return (SUPPORTED_UI_LOCALES as readonly string[]).includes(value)
}

/**
 * Strips POSIX encoding/modifier suffixes (e.g. `.UTF-8`, `@euro`) and converts `_` to `-`.
 */
export function normalizeLocaleTag(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 64) return null
  // Reject ASCII control characters.
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return null
  }
  const withoutEncoding = trimmed.split(/[.@]/u, 1)[0]?.trim() ?? ''
  if (withoutEncoding.length === 0) return null
  return withoutEncoding.replaceAll('_', '-')
}

function parseIntlLocale(tag: string): Intl.Locale | null {
  try {
    return new Intl.Locale(tag)
  } catch {
    return null
  }
}

/**
 * Strictly matches a single BCP-47 / POSIX locale tag to a supported UI locale.
 * Simplified Chinese matches iff `language === 'zh'` AND (`script === 'Hans'` OR
 * (`!script` AND `region` in `{'CN', 'SG'}`)). Traditional Chinese (`zh-Hant`, `zh-TW`,
 * `zh-HK`, `zh-MO`) and bare `zh` deliberately return `null` so callers fall back to `'en'`.
 */
export function matchSupportedUiLocale(raw: string | null | undefined): SupportedUiLocale | null {
  const normalized = normalizeLocaleTag(raw)
  if (!normalized) return null
  const parsed = parseIntlLocale(normalized)
  if (!parsed) return null

  const language = parsed.language.toLowerCase()
  const script = parsed.script
  const region = parsed.region?.toUpperCase()

  if (language === 'zh') {
    if (script === 'Hans') return 'zh-Hans'
    if (!script && (region === 'CN' || region === 'SG')) return 'zh-Hans'
    return null
  }

  if (language === 'en') {
    return 'en'
  }

  return null
}

/**
 * Normalizes a persisted or external locale preference value.
 * Legacy `'zh-CN'` / `'zh_CN'` maps cleanly to `'zh-Hans'`; valid forward-compatible
 * BCP-47 tags (`2..35` chars) are preserved; invalid values fall back to `'system'`.
 */
export function normalizeStoredLocalePreference(raw: string | null | undefined): LocalePreference {
  if (typeof raw !== 'string') return 'system'
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'system') return 'system'

  const normalized = normalizeLocaleTag(trimmed)
  if (!normalized) return 'system'

  const lower = normalized.toLowerCase()
  if (lower === 'zh-cn' || lower === 'zh-hans') return 'zh-Hans'
  if (lower === 'en') return 'en'

  if (
    normalized.length >= LOCALE_TAG_MIN_LENGTH &&
    normalized.length <= LOCALE_TAG_MAX_LENGTH &&
    BCP47_LOCALE_TAG_PATTERN.test(normalized)
  ) {
    return normalized
  }
  return 'system'
}

/**
 * Resolves the system UI locale from OS preferred languages.
 * Strictly inspects ONLY index `0` (`app.getPreferredSystemLanguages()[0]`).
 * Never inspects secondary languages or `app.getLocale()`.
 */
export function resolveSystemLocale(
  preferredSystemLanguages: readonly string[] | null | undefined,
): SupportedUiLocale {
  const primary = preferredSystemLanguages?.[0]
  return matchSupportedUiLocale(primary) === 'zh-Hans' ? 'zh-Hans' : 'en'
}

export interface ResolvedLocaleState {
  readonly locale: SupportedUiLocale
  readonly systemLocale: SupportedUiLocale
  readonly direction: LocaleDirection
}

/**
 * Resolves the effective UI locale from a stored preference and OS preferred languages.
 * Unknown explicit tags (e.g. from a future version downgrade) safely fall back to `'en'`
 * in memory rather than being overridden by OS settings.
 */
export function resolveLocale(
  preference: string | null | undefined,
  preferredSystemLanguages: readonly string[] | null | undefined,
): ResolvedLocaleState {
  const systemLocale = resolveSystemLocale(preferredSystemLanguages)
  const normalizedPreference = normalizeStoredLocalePreference(preference)
  const locale: SupportedUiLocale =
    normalizedPreference === 'system'
      ? systemLocale
      : matchSupportedUiLocale(normalizedPreference) === 'zh-Hans'
        ? 'zh-Hans'
        : 'en'

  return {
    locale,
    systemLocale,
    direction: getLocaleDirection(locale),
  }
}
