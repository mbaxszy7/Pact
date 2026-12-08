import { describe, expect, it } from 'vitest'

import { parseAgyPromptTerminalReply } from './agy/frame-validator'
import {
  extractAgyUsageUpdate,
  extractClaudeAssistantUsage,
  extractClaudeResultUsage,
  extractCodexTokenUsage,
} from './usage-metrics-normalizer'

describe('usage-metrics-normalizer', () => {
  it('extracts Claude assistant instantaneous context occupancy and omits missing window honestly', () => {
    const withoutWindow = extractClaudeAssistantUsage({
      input_tokens: 1_200,
      output_tokens: 340,
      cache_read_input_tokens: 40_000,
      cache_creation_input_tokens: 2_800,
    })
    expect(withoutWindow).toEqual({
      inputTokens: 1_200,
      outputTokens: 340,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 2_800,
      contextUsedTokens: 44_000,
    })
    expect(withoutWindow?.contextWindowTokens).toBeUndefined()

    const withWindow = extractClaudeAssistantUsage(
      { input_tokens: 500, cache_read_input_tokens: 9_500 },
      200_000,
    )
    expect(withWindow?.contextUsedTokens).toBe(10_000)
    expect(withWindow?.contextWindowTokens).toBe(200_000)
  })

  it('extracts Claude result totals, duration, and exact modelUsage contextWindow without fabricating missing ceilings', () => {
    const result = extractClaudeResultUsage(
      {
        duration_ms: 4_321,
        usage: {
          input_tokens: 3_000,
          output_tokens: 900,
          cache_read_input_tokens: 80_000,
          cache_creation_input_tokens: 4_000,
        },
        modelUsage: {
          'claude-sonnet-4-5': { contextWindow: 200_000 },
          'claude-haiku-4-5': { contextWindow: 100_000 },
        },
      },
      'claude-sonnet-4-5',
      45_000,
    )
    expect(result).toEqual({
      inputTokens: 3_000,
      outputTokens: 900,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 4_000,
      contextUsedTokens: 45_000,
      contextWindowTokens: 200_000,
      durationMs: 4_321,
    })

    // Missing modelUsage must never synthesize a fake 200k ceiling.
    const noWindow = extractClaudeResultUsage(
      {
        duration_ms: 1_500,
        usage: { input_tokens: 500, output_tokens: 100 },
      },
      'claude-sonnet-4-5',
    )
    expect(noWindow?.contextWindowTokens).toBeUndefined()
    expect(noWindow?.durationMs).toBe(1_500)
  })

  it('extracts Codex tokenUsage in both camelCase and snake_case wire shapes', () => {
    const camel = extractCodexTokenUsage({
      tokenUsage: {
        last: { inputTokens: 20_000, cachedInputTokens: 35_000, outputTokens: 800 },
        total: { inputTokens: 60_000, cachedInputTokens: 90_000, outputTokens: 2_500 },
        modelContextWindow: 258_400,
      },
    })
    expect(camel).toEqual({
      inputTokens: 60_000,
      outputTokens: 2_500,
      cacheReadTokens: 90_000,
      contextUsedTokens: 55_000,
      contextWindowTokens: 258_400,
    })

    const snakeMissingWindow = extractCodexTokenUsage({
      token_usage: {
        last_token_usage: { input_tokens: 8_000, cached_input_tokens: 4_000 },
        total_token_usage: { input_tokens: 15_000, output_tokens: 600, cached_input_tokens: 4_000 },
      },
    })
    expect(snakeMissingWindow).toEqual({
      inputTokens: 15_000,
      outputTokens: 600,
      cacheReadTokens: 4_000,
      contextUsedTokens: 12_000,
    })
    expect(snakeMissingWindow?.contextWindowTokens).toBeUndefined()
  })

  it('extracts Antigravity usage_update with and without size and ignores invalid numbers', () => {
    const full = extractAgyUsageUpdate({
      used: 62_400,
      size: 1_048_576,
      usage: { inputTokens: 60_000, outputTokens: 2_400, cacheReadTokens: 10_000 },
    })
    expect(full).toEqual({
      inputTokens: 60_000,
      outputTokens: 2_400,
      cacheReadTokens: 10_000,
      contextUsedTokens: 62_400,
      contextWindowTokens: 1_048_576,
    })

    const noSize = extractAgyUsageUpdate({ used: 18_000, size: 0 })
    expect(noSize).toEqual({ contextUsedTokens: 18_000 })
    expect(noSize?.contextWindowTokens).toBeUndefined()

    expect(extractAgyUsageUpdate({ used: -5, size: Number.NaN })).toBeUndefined()

    // Standard ACP PromptResponse.usage uses cachedReadTokens / cachedWriteTokens / thoughtTokens.
    const acpPromptUsage = extractAgyUsageUpdate({
      inputTokens: 19_200,
      outputTokens: 320,
      thoughtTokens: 180,
      cachedReadTokens: 14_000,
      cachedWriteTokens: 400,
      totalTokens: 19_700,
    })
    expect(acpPromptUsage).toEqual({
      inputTokens: 19_200,
      outputTokens: 500,
      cacheReadTokens: 14_000,
      cacheWriteTokens: 400,
    })

    // Terminal session/prompt reply extracts result.usage cleanly.
    const parsedReply = parseAgyPromptTerminalReply(
      {
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 12_000,
            outputTokens: 450,
            cachedReadTokens: 8_000,
          },
        },
      },
      undefined,
    )
    expect(parsedReply).toEqual({
      ok: true,
      stopReason: 'end_turn',
      usage: {
        inputTokens: 12_000,
        outputTokens: 450,
        cacheReadTokens: 8_000,
      },
    })
  })
})
