import { beforeEach, describe, expect, it } from 'vitest'

import {
  BUNDLED_CATALOGS,
  clearIntlFormatterCache,
  createFormatters,
  createI18n,
  enCatalog,
  extractMessagePlaceholders,
  getIntlFormatterCacheSize,
  isPluralMessage,
  loadLocaleCatalog,
  MAX_INTL_FORMATTER_CACHE_SIZE,
  normalizeStoredLocalePreference,
  registerLocaleCatalogLoader,
  resolveLocale,
  resolveSystemLocale,
  zhHansCatalog,
} from './index.js'
import { createNativeTranslator, NATIVE_CATALOGS } from './native.js'
import {
  createI18n as createRendererI18n,
  enRendererCatalog,
  isLocaleCatalogLoaded,
  preloadLocaleCatalog,
} from './renderer.js'

function collectPlaceholders(
  value: string | Readonly<Record<string, string | undefined>>,
): Set<string> {
  if (typeof value === 'string') return extractMessagePlaceholders(value)
  const out = new Set<string>()
  for (const form of Object.values(value)) {
    if (typeof form === 'string') {
      for (const name of extractMessagePlaceholders(form)) out.add(name)
    }
  }
  return out
}

describe('@pact/i18n strict OS locale matching & resolution', () => {
  it.each([
    [['zh-CN'], 'zh-Hans'],
    [['zh-SG'], 'zh-Hans'],
    [['zh-Hans'], 'zh-Hans'],
    [['zh-Hans-CN'], 'zh-Hans'],
    [['zh-Hans-SG'], 'zh-Hans'],
    [['zh-Hans-HK'], 'zh-Hans'],
    [['zh_CN.UTF-8'], 'zh-Hans'],
    [['zh_SG.UTF-8@variant'], 'zh-Hans'],
    [['zh-CN', 'en-US'], 'zh-Hans'],
    [['zh-TW'], 'en'],
    [['zh-HK'], 'en'],
    [['zh-MO'], 'en'],
    [['zh-Hant'], 'en'],
    [['zh-Hant-TW'], 'en'],
    [['zh-Hant-CN'], 'en'],
    [['zh'], 'en'],
    [['en-US', 'zh-Hans-CN'], 'en'],
    [['ja-JP', 'zh-CN'], 'en'],
    [[], 'en'],
    [[''], 'en'],
    [['not valid tag!!!'], 'en'],
  ] as const)('resolveSystemLocale(%j) -> %s', (preferredLanguages, expected) => {
    expect(resolveSystemLocale(preferredLanguages)).toBe(expected)
  })

  it('handles undefined/null preferred language lists safely', () => {
    expect(resolveSystemLocale(undefined)).toBe('en')
    expect(resolveSystemLocale(null)).toBe('en')
  })

  it('normalizes legacy zh-CN preferences and falls back unknown future BCP-47 tags to en without OS override', () => {
    expect(normalizeStoredLocalePreference('zh-CN')).toBe('zh-Hans')
    expect(normalizeStoredLocalePreference('zh_cn.UTF-8')).toBe('zh-Hans')
    expect(normalizeStoredLocalePreference('zh-Hans')).toBe('zh-Hans')
    expect(normalizeStoredLocalePreference('EN')).toBe('en')
    expect(normalizeStoredLocalePreference('ja-JP')).toBe('ja-JP')
    expect(normalizeStoredLocalePreference('bad value!!')).toBe('system')

    expect(resolveLocale('system', ['zh-Hans-CN'])).toEqual({
      locale: 'zh-Hans',
      systemLocale: 'zh-Hans',
      direction: 'ltr',
    })
    expect(resolveLocale('zh-CN', ['en-US'])).toEqual({
      locale: 'zh-Hans',
      systemLocale: 'en',
      direction: 'ltr',
    })
    // Unknown future explicit locale tag falls back to 'en' even on a zh-Hans host.
    expect(resolveLocale('fr-FR', ['zh-Hans-CN'])).toEqual({
      locale: 'en',
      systemLocale: 'zh-Hans',
      direction: 'ltr',
    })
  })
})

describe('@pact/i18n translator, plurals, interpolation & LRU Intl cache', () => {
  beforeEach(() => {
    clearIntlFormatterCache()
  })

  it('selects CLDR plural forms and preserves technical numeric strings without thousands separators', () => {
    const en = createI18n('en')
    const nativeEn = createNativeTranslator('en')
    const nativeZh = createNativeTranslator('zh-Hans')

    expect(nativeEn.t('native.presence.overlay.unread', { count: 1 })).toBe(
      '1 unread Session notification',
    )
    expect(nativeEn.t('native.presence.overlay.unread', { count: 3 })).toBe(
      '3 unread Session notifications',
    )
    expect(nativeEn.t('native.presence.overlay.unread', { count: 1240 })).toBe(
      '1,240 unread Session notifications',
    )
    expect(nativeZh.t('native.presence.overlay.unread', { count: 1 })).toBe('1 条未读会话通知')
    expect(nativeZh.t('native.presence.overlay.unread', { count: 3 })).toBe('3 条未读会话通知')

    // Technical revision/ID numbers passed as strings must never gain thousands separators.
    expect(nativeEn.t('native.dialog.fallback_quit.active_items', { count: '12345' })).toBe(
      'Active items: 12345',
    )
    expect(nativeZh.t('native.dialog.fallback_quit.active_items', { count: '12345' })).toBe(
      '进行中的任务：12345',
    )

    expect(en.tKey('common.retry')).toBe('Try again')
    expect(en.tKey('unknown.missing.key')).toBeUndefined()
  })

  it('excludes native.* keys from @pact/i18n/renderer and lazy-loads zh-Hans catalog on demand', async () => {
    expect(Object.keys(enRendererCatalog).some((key) => key.startsWith('native.'))).toBe(false)
    expect(isLocaleCatalogLoaded('en')).toBe(true)

    await preloadLocaleCatalog('zh-Hans')
    expect(isLocaleCatalogLoaded('zh-Hans')).toBe(true)
    const zhRenderer = createRendererI18n('zh-Hans')
    expect(zhRenderer.t('common.retry')).toBe('重试')
    expect(zhRenderer.t('web.loading.workspace')).toBe('正在加载工作区…')
  })

  it('bounds the shared Intl formatter LRU cache to MAX_INTL_FORMATTER_CACHE_SIZE (32)', () => {
    const fmt = createFormatters('en')
    for (let i = 0; i < 64; i += 1) {
      fmt.formatNumber(i, {
        minimumIntegerDigits: (i % 16) + 1,
        minimumFractionDigits: Math.floor(i / 16),
      })
    }
    expect(getIntlFormatterCacheSize()).toBeLessThanOrEqual(MAX_INTL_FORMATTER_CACHE_SIZE)
    expect(getIntlFormatterCacheSize()).toBe(MAX_INTL_FORMATTER_CACHE_SIZE)
  })

  it('verifies exact key, non-empty value, and placeholder parity across en and zh-Hans catalogs', () => {
    const enEntries = new Map(Object.entries(enCatalog))
    const zhEntries = new Map(Object.entries(zhHansCatalog))
    expect([...zhEntries.keys()].toSorted()).toEqual([...enEntries.keys()].toSorted())

    const problems: string[] = []
    for (const [key, enValue] of enEntries) {
      const zhValue = zhEntries.get(key)
      if (zhValue === undefined) {
        problems.push(`missing:${key}`)
        continue
      }
      if (isPluralMessage(zhValue) !== isPluralMessage(enValue)) {
        problems.push(`shape:${key}`)
        continue
      }
      if (typeof enValue === 'string') {
        if (enValue.trim().length === 0) problems.push(`empty-en:${key}`)
        if (typeof zhValue !== 'string' || zhValue.trim().length === 0) {
          problems.push(`empty-zh:${key}`)
        }
      } else {
        for (const form of Object.values(enValue)) {
          if (form !== undefined && form.trim().length === 0) problems.push(`empty-en:${key}`)
        }
        if (isPluralMessage(zhValue)) {
          if (zhValue.other.trim().length === 0) problems.push(`empty-zh-other:${key}`)
          for (const form of Object.values(zhValue)) {
            if (form !== undefined && form.trim().length === 0) problems.push(`empty-zh:${key}`)
          }
        }
      }
      const enParams = [...collectPlaceholders(enValue)].toSorted().join(',')
      const zhParams = [...collectPlaceholders(zhValue)].toSorted().join(',')
      if (enParams !== zhParams) {
        problems.push(`params:${key}:${enParams}!=${zhParams}`)
      }
    }
    expect(problems).toEqual([])
  })

  it('supports the lightweight @pact/i18n/native subpath and async loader seam for future locales', async () => {
    const nativeZh = createNativeTranslator('zh-Hans')
    expect(nativeZh.t('native.menu.diagnostics')).toBe('诊断')
    expect(nativeZh.t('native.menu.debug_logging_30m')).toBe('调试日志（30 分钟）')
    expect(Object.keys(NATIVE_CATALOGS['zh-Hans']).toSorted()).toEqual(
      Object.keys(NATIVE_CATALOGS.en).toSorted(),
    )

    expect(await loadLocaleCatalog('zh-Hans')).toBe(BUNDLED_CATALOGS['zh-Hans'])
    expect(await loadLocaleCatalog('fr')).toBe(enCatalog)

    let loadCalls = 0
    const unregister = registerLocaleCatalogLoader('fr', async () => {
      loadCalls += 1
      return enCatalog
    })
    try {
      expect(await loadLocaleCatalog('fr')).toBe(enCatalog)
      expect(await loadLocaleCatalog('fr')).toBe(enCatalog)
      expect(loadCalls).toBe(1)
    } finally {
      unregister()
    }
  })
})
