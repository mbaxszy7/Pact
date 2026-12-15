import { describe, expect, it } from 'vitest'

import { MAX_PROVIDER_USAGE_POOLS } from '@pact/contracts'

import { parseClaudeRateLimits } from './claude-usage-parser.js'

const sessionReset = '2026-12-15T12:00:00.000Z'
const weeklyReset = '2026-12-21T12:00:00.000Z'
const fiveHour = { usedPercent: 18, resetsAt: sessionReset }
const sevenDay = { usedPercent: 42, resetsAt: weeklyReset }
const fableWeekly = { usedPercent: 73, resetsAt: weeklyReset }
const fableModel = { id: 'claude_fable_5', display_name: 'Fable 5.2' }

const standardLimits = {
  five_hour: { utilization: 18, resets_at: sessionReset },
  seven_day: { utilization: 42, resets_at: weeklyReset },
}

const fableWeeklyLimit = {
  kind: 'weekly_scoped',
  group: 'weekly',
  scope: { model: fableModel },
  percent: 73,
  resets_at: weeklyReset,
}

describe('parseClaudeRateLimits', () => {
  it('projects CLI 2.1.332 limits without duplicating Fable or assigning uncapped spend a percentage', () => {
    expect(
      parseClaudeRateLimits({
        ...standardLimits,
        limits: [
          { kind: 'session', group: 'session', percent: 18, resets_at: sessionReset },
          { kind: 'weekly_all', group: 'weekly', percent: 42, resets_at: weeklyReset },
          fableWeeklyLimit,
        ],
        model_scoped: [{ ...fableModel, utilization: 73, resets_at: weeklyReset }],
        extra_usage: {
          is_enabled: true,
          used_credits: 5310,
          monthly_limit: null,
          utilization: null,
        },
        spend: {
          enabled: true,
          used: { amount_minor: 5310, currency: 'USD', exponent: 2 },
          limit: null,
          percent: 0,
        },
      }),
    ).toStrictEqual({
      fiveHour,
      sevenDay,
      pools: [
        {
          id: 'all-models',
          label: 'All models',
          category: 'primary',
          ordinal: 1,
          fiveHour,
          sevenDay,
        },
        {
          id: 'fable',
          label: 'Fable',
          category: 'model',
          ordinal: 2,
          fiveHour: null,
          sevenDay: fableWeekly,
        },
      ],
      extraUsage: {
        enabled: true,
        usedMinor: 5310,
        limitMinor: null,
        usedPercent: null,
        currency: 'USD',
        decimalPlaces: 2,
      },
    })
  })

  it('merges scoped session and weekly windows for the same model', () => {
    const { pools } = parseClaudeRateLimits({
      ...standardLimits,
      limits: [
        fableWeeklyLimit,
        {
          kind: 'session_scoped',
          group: 'session',
          scope: { model: { display_name: 'Fable' } },
          percent: 37,
          resets_at: sessionReset,
        },
      ],
    })
    expect(pools).toHaveLength(2)
    expect(pools?.[1]).toMatchObject({
      id: 'fable',
      fiveHour: { usedPercent: 37, resetsAt: sessionReset },
      sevenDay: fableWeekly,
    })
  })

  it('uses legacy Opus and Sonnet windows as fallbacks to limits and model_scoped', () => {
    const legacy = {
      seven_day_opus: { utilization: 7, resets_at: weeklyReset },
      seven_day_sonnet: { utilization: 9, resets_at: weeklyReset },
    }
    const legacyPools = parseClaudeRateLimits(legacy).pools
    expect(legacyPools?.map((pool) => [pool.label, pool.sevenDay?.usedPercent])).toEqual([
      ['Opus', 7],
      ['Sonnet', 9],
    ])

    const pools = parseClaudeRateLimits({
      ...legacy,
      limits: [
        { ...fableWeeklyLimit, scope: { model: { display_name: 'Opus 4.8' } }, percent: 27 },
      ],
      model_scoped: [{ id: 'claude-sonnet-5', utilization: 29, resets_at: weeklyReset }],
    }).pools
    expect(pools?.map((pool) => [pool.label, pool.sevenDay?.usedPercent])).toEqual([
      ['Opus', 27],
      ['Sonnet', 29],
    ])
  })

  it('omits pools for standard unscoped limits', () => {
    expect(parseClaudeRateLimits(standardLimits)).toStrictEqual({ fiveHour, sevenDay })
  })

  it.each([
    ['claude_fable_5', 'fable', 'Fable'],
    ['Fable 5.2', 'fable', 'Fable'],
    ['Opus 4.8', 'opus', 'Opus'],
    ['claude-sonnet-5', 'sonnet', 'Sonnet'],
    ['Haiku', 'haiku', 'Haiku'],
  ])('normalizes %s to %s', (display_name, id, label) => {
    expect(
      parseClaudeRateLimits({ model_scoped: [{ display_name, utilization: 12 }] }).pools,
    ).toEqual([
      {
        id,
        label,
        category: 'model',
        ordinal: 1,
        fiveHour: null,
        sevenDay: { usedPercent: 12, resetsAt: null },
      },
    ])
  })

  it('keeps custom models anonymous and deduplicates by ID before display name within the pool cap', () => {
    const { pools } = parseClaudeRateLimits({
      ...standardLimits,
      limits: [
        {
          kind: 'session_scoped',
          scope: { model: { id: 'team-a', display_name: 'Opus Team' } },
          percent: 11,
        },
      ],
      model_scoped: [
        { id: 'team-a', display_name: 'Renamed Team', utilization: 21 },
        { id: 'team-b', display_name: 'Opus Team', utilization: 22 },
        { display_name: 'Opus', utilization: 23 },
        { display_name: 'Haiku', utilization: 24 },
      ],
    })
    expect(pools).toHaveLength(MAX_PROVIDER_USAGE_POOLS)
    expect(pools?.map(({ id, label, ordinal }) => ({ id, label, ordinal }))).toEqual([
      { id: 'all-models', label: 'All models', ordinal: 1 },
      { id: 'model', label: 'Model', ordinal: 2 },
      { id: 'model-2', label: 'Model 2', ordinal: 3 },
      { id: 'opus', label: 'Opus', ordinal: 4 },
    ])
    expect(pools?.[1]).toMatchObject({
      fiveHour: { usedPercent: 11 },
      sevenDay: { usedPercent: 21 },
    })
    expect(pools?.[2]).toMatchObject({ fiveHour: null, sevenDay: { usedPercent: 22 } })
  })
})

describe('Claude Extra Usage money', () => {
  it.each([
    { currency: 'USD', decimalPlaces: 2 },
    { currency: 'EUR', decimalPlaces: 2 },
    { currency: 'JPY', decimalPlaces: 0 },
  ])(
    'combines compatible $currency units and derives a capped ratio',
    ({ currency, decimalPlaces }) => {
      expect(
        parseClaudeRateLimits({
          extra_usage: { is_enabled: true, currency, used_credits: 5310 },
          spend: { limit: { currency, amount_minor: 10_000 } },
        }).extraUsage,
      ).toEqual({
        enabled: true,
        currency,
        decimalPlaces,
        usedMinor: 5310,
        limitMinor: 10_000,
        usedPercent: 53,
      })
    },
  )

  it.each([
    { currency: 'JPY', exponent: 2 },
    { currency: 'USD', exponent: 0 },
  ])(
    'rejects spend in $currency at scale $exponent when extra_usage reports USD at scale 2',
    (units) => {
      expect(
        parseClaudeRateLimits({
          extra_usage: { is_enabled: true, used_credits: 5310, currency: 'USD', decimal_places: 2 },
          spend: { limit: { amount_minor: 10_000, ...units }, percent: 80 },
        }).extraUsage,
      ).toEqual({
        enabled: true,
        currency: 'USD',
        decimalPlaces: 2,
        usedMinor: 5310,
        limitMinor: null,
        usedPercent: null,
      })
    },
  )

  it.each([
    { currency: 'JPY', exponent: 2 },
    { currency: 'USD', exponent: 0 },
  ])(
    'drops a spend limit in $currency at scale $exponent when spend.used reports USD at scale 2',
    (units) => {
      expect(
        parseClaudeRateLimits({
          spend: {
            enabled: true,
            used: { amount_minor: 5310, currency: 'USD', exponent: 2 },
            limit: { amount_minor: 10_000, ...units },
            percent: 80,
          },
        }).extraUsage,
      ).toEqual({
        enabled: true,
        currency: 'USD',
        decimalPlaces: 2,
        usedMinor: 5310,
        limitMinor: null,
        usedPercent: null,
      })
    },
  )

  it.each([null, 10_000])(
    'honors spend_limit_reached over utilization: 0 with a limit of %s',
    (limitMinor) => {
      expect(
        parseClaudeRateLimits({
          extra_usage: {
            is_enabled: true,
            spend_limit_reached: true,
            used_credits: null,
            monthly_limit: limitMinor,
            utilization: 0,
          },
        }).extraUsage,
      ).toEqual({
        enabled: true,
        usedMinor: null,
        limitMinor,
        usedPercent: limitMinor === null ? null : 100,
        currency: 'USD',
        decimalPlaces: 2,
        limitReached: true,
      })
    },
  )

  it('omits explicitly disabled extra usage even if spend reports enabled', () => {
    expect(
      parseClaudeRateLimits({
        extra_usage: { is_enabled: false, used_credits: 5310, spend_limit_reached: true },
        spend: { enabled: true, used: { amount_minor: 5310 } },
      }),
    ).toStrictEqual({ fiveHour: null, sevenDay: null })
  })
})
