import {
  MAX_PROVIDER_USAGE_POOLS,
  type ProviderUsageExtraUsage,
  type ProviderUsagePool,
  type ProviderUsageWindow,
} from '@pact/contracts'

interface ClaudeRateLimits {
  fiveHour: ProviderUsageWindow | null
  sevenDay: ProviderUsageWindow | null
  pools?: ProviderUsagePool[]
  extraUsage?: ProviderUsageExtraUsage
}

type WindowKey = 'fiveHour' | 'sevenDay'

const MODELS = [
  {
    pattern: /^(?:claude[\s_-]+)?fable(?:[\s_-]+\d+(?:[.\s_-]\d+)*)?$/iu,
    id: 'fable',
    label: 'Fable',
  },
  {
    pattern: /^(?:claude[\s_-]+)?opus(?:[\s_-]+\d+(?:[.\s_-]\d+)*)?$/iu,
    id: 'opus',
    label: 'Opus',
  },
  {
    pattern: /^(?:claude[\s_-]+)?sonnet(?:[\s_-]+\d+(?:[.\s_-]\d+)*)?$/iu,
    id: 'sonnet',
    label: 'Sonnet',
  },
  {
    pattern: /^(?:claude[\s_-]+)?haiku(?:[\s_-]+\d+(?:[.\s_-]\d+)*)?$/iu,
    id: 'haiku',
    label: 'Haiku',
  },
]

const ZERO_DECIMAL_CURRENCIES = new Set([
  'JPY',
  'KRW',
  'VND',
  'CLP',
  'ISK',
  'HUF',
  'TWD',
  'PYG',
  'UGX',
  'RWF',
  'GNF',
  'KMF',
  'XAF',
  'XOF',
  'XPF',
])

interface MoneyUnits {
  currency: string | undefined
  decimalPlaces: number | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function readArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function clampPercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(100, Math.max(0, value))
    : null
}

function parseWindow(value: unknown, percent?: unknown): ProviderUsageWindow | null {
  const record = readRecord(value)
  const usedPercent = clampPercent(percent) ?? clampPercent(record?.utilization)
  if (usedPercent === null) return null
  const resetMs = typeof record?.resets_at === 'string' ? Date.parse(record.resets_at) : NaN
  const resetsAt = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null
  return {
    usedPercent: Math.round(usedPercent),
    resetsAt: resetsAt?.length === 24 ? resetsAt : null,
  }
}

function modelWindowKey(kind: unknown, group: unknown): WindowKey | undefined {
  const name = typeof kind === 'string' ? kind : ''
  if (group === 'session' || /^(?:session|five_hour|5h)(?:_|$)/iu.test(name)) return 'fiveHour'
  if (group === 'weekly' || /^(?:weekly|seven_day|7d)(?:_|$)/iu.test(name)) return 'sevenDay'
  return undefined
}

function readMinor(value: unknown, minimum: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const rounded = Math.round(value)
  return rounded >= minimum && rounded <= 1_000_000_000_000 ? rounded : null
}

function readCurrency(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z]{3}$/u.test(value) ? value.toUpperCase() : undefined
}

function readDecimalPlaces(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4
    ? value
    : undefined
}

function haveCompatibleUnits(left: MoneyUnits, right: MoneyUnits): boolean {
  return (
    (left.currency === undefined ||
      right.currency === undefined ||
      left.currency === right.currency) &&
    (left.decimalPlaces === undefined ||
      right.decimalPlaces === undefined ||
      left.decimalPlaces === right.decimalPlaces)
  )
}

function parseExtraUsage(record: Record<string, unknown>): ProviderUsageExtraUsage | undefined {
  const extra = readRecord(record.extra_usage)
  const spend = readRecord(record.spend)
  const enabled =
    extra?.is_enabled === true || (record.extra_usage == null && spend?.enabled === true)
  if (!enabled) return undefined

  const spendUsed = readRecord(spend?.used)
  const spendLimit = readRecord(spend?.limit)
  const extraSource = {
    usedMinor: readMinor(extra?.used_credits, 0),
    limitMinor: readMinor(extra?.monthly_limit, 1),
    currency: readCurrency(extra?.currency),
    decimalPlaces: readDecimalPlaces(extra?.decimal_places),
  }
  const usedUnits = {
    currency: readCurrency(spendUsed?.currency),
    decimalPlaces: readDecimalPlaces(spendUsed?.exponent),
  }
  const limitUnits = {
    currency: readCurrency(spendLimit?.currency),
    decimalPlaces: readDecimalPlaces(spendLimit?.exponent),
  }
  const spendLimitMatches = haveCompatibleUnits(usedUnits, limitUnits)
  const spendSource = {
    usedMinor: readMinor(spendUsed?.amount_minor, 0),
    limitMinor: spendLimitMatches ? readMinor(spendLimit?.amount_minor ?? spend?.limit, 1) : null,
    currency: usedUnits.currency ?? (spendLimitMatches ? limitUnits.currency : undefined),
    decimalPlaces:
      usedUnits.decimalPlaces ?? (spendLimitMatches ? limitUnits.decimalPlaces : undefined),
  }
  const compatibleSpend = haveCompatibleUnits(extraSource, spendSource) ? spendSource : undefined
  const usedMinor = extraSource.usedMinor ?? compatibleSpend?.usedMinor ?? null
  const limitMinor = extraSource.limitMinor ?? compatibleSpend?.limitMinor ?? null
  const currency = extraSource.currency ?? compatibleSpend?.currency ?? 'USD'
  const decimalPlaces =
    extraSource.decimalPlaces ??
    compatibleSpend?.decimalPlaces ??
    (ZERO_DECIMAL_CURRENCIES.has(currency) ? 0 : 2)

  const limitReached = extra?.spend_limit_reached === true
  let usedPercent = clampPercent(extra?.utilization)
  if (limitReached) {
    usedPercent = limitMinor !== null ? 100 : null
  } else if (usedPercent === null && limitMinor !== null) {
    if (compatibleSpend && spendLimitMatches && spend?.limit != null) {
      usedPercent = clampPercent(spend.percent)
    }
    if (usedPercent === null && usedMinor !== null) {
      usedPercent = Math.round(Math.min(100, (usedMinor / limitMinor) * 100))
    }
  }
  if (!limitReached && usedMinor === null && limitMinor === null && usedPercent === null) {
    return undefined
  }

  return {
    enabled,
    usedMinor,
    limitMinor,
    usedPercent,
    currency,
    decimalPlaces,
    ...(limitReached ? { limitReached } : {}),
  }
}

export function parseClaudeRateLimits(rateLimits: unknown): ClaudeRateLimits {
  const record = readRecord(rateLimits)
  if (!record) return { fiveHour: null, sevenDay: null }

  let fiveHour = parseWindow(record.five_hour)
  let sevenDay = parseWindow(record.seven_day)
  const models = new Map<string, ProviderUsagePool>()
  let unknownCount = 0

  const addModelWindow = (
    model: Record<string, unknown>,
    key: WindowKey,
    window: ProviderUsageWindow,
  ): void => {
    const displayName = typeof model.display_name === 'string' ? model.display_name.trim() : ''
    const modelId = typeof model.id === 'string' ? model.id.trim() : ''
    const known =
      MODELS.find(({ pattern }) => pattern.test(displayName)) ??
      MODELS.find(({ pattern }) => pattern.test(modelId))
    // Raw model names are used only as local deduplication keys.
    const modelKey = modelId
      ? `id:${modelId.toLowerCase()}`
      : displayName
        ? `name:${displayName.toLowerCase()}`
        : `unnamed:${models.size}`
    const deduplicationKey = known?.id ?? modelKey
    const pool = models.get(deduplicationKey)
    if (pool) {
      pool[key] ??= window
      return
    }
    if (models.size >= MAX_PROVIDER_USAGE_POOLS) return
    if (!known) unknownCount += 1
    models.set(deduplicationKey, {
      id: known?.id ?? (unknownCount > 1 ? `model-${unknownCount}` : 'model'),
      label: known?.label ?? (unknownCount > 1 ? `Model ${unknownCount}` : 'Model'),
      category: 'model',
      fiveHour: null,
      sevenDay: null,
      [key]: window,
    })
  }

  for (const value of readArray(record.limits)) {
    const entry = readRecord(value)
    if (!entry) continue
    const window = parseWindow(entry, entry.percent)
    if (!window) continue
    const scope = readRecord(entry.scope)
    const model = readRecord(scope?.model)
    if (model) {
      const key = modelWindowKey(entry.kind, entry.group)
      if (key) addModelWindow(model, key, window)
    } else if (scope?.model == null && scope?.surface == null) {
      if (entry.kind === 'session') fiveHour ??= window
      if (entry.kind === 'weekly_all') sevenDay ??= window
    }
  }

  for (const value of readArray(record.model_scoped)) {
    const model = readRecord(value)
    if (!model) continue
    const window = parseWindow(model)
    if (window) addModelWindow(model, 'sevenDay', window)
  }

  for (const model of ['opus', 'sonnet']) {
    const window = parseWindow(record[`seven_day_${model}`])
    if (window) addModelWindow({ id: model }, 'sevenDay', window)
  }

  const pools: ProviderUsagePool[] = []
  if (models.size > 0) {
    if (fiveHour || sevenDay) {
      pools.push({
        id: 'all-models',
        label: 'All models',
        category: 'primary',
        ordinal: 1,
        fiveHour,
        sevenDay,
      })
    }
    for (const pool of models.values()) {
      if (pools.length >= MAX_PROVIDER_USAGE_POOLS) break
      pools.push({ ...pool, ordinal: pools.length + 1 })
    }
  }

  const extraUsage = parseExtraUsage(record)
  return {
    fiveHour,
    sevenDay,
    ...(pools.length ? { pools } : {}),
    ...(extraUsage ? { extraUsage } : {}),
  }
}
