import { MAX_USAGE_DURATION_MS, MAX_USAGE_TOKEN_COUNT, type RunUsageMetrics } from '@pact/contracts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampNonNegInt(value: unknown, max = MAX_USAGE_TOKEN_COUNT): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.min(max, Math.trunc(value))
}

function clampPosInt(value: unknown, max = MAX_USAGE_TOKEN_COUNT): number | undefined {
  const n = clampNonNegInt(value, max)
  return n !== undefined && n > 0 ? n : undefined
}

function readNum(obj: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in obj && obj[key] !== undefined) return obj[key]
  }
  return undefined
}

function nonEmptyUsage(usage: RunUsageMetrics): RunUsageMetrics | undefined {
  return Object.keys(usage).length > 0 ? usage : undefined
}

/**
 * Extracts instantaneous context occupancy & token counts from a Claude SDK `assistant` frame.
 * Context occupancy is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
 * of the latest model request (never cumulative across turns).
 */
export function extractClaudeAssistantUsage(
  rawUsage: unknown,
  knownContextWindow?: number,
): RunUsageMetrics | undefined {
  if (!isRecord(rawUsage)) return undefined
  const inputTokens = clampNonNegInt(rawUsage.input_tokens)
  const outputTokens = clampNonNegInt(rawUsage.output_tokens)
  const cacheReadTokens = clampNonNegInt(rawUsage.cache_read_input_tokens)
  const cacheWriteTokens = clampNonNegInt(rawUsage.cache_creation_input_tokens)
  const hasOccupancyComponent =
    inputTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined
  const contextUsedTokens = hasOccupancyComponent
    ? Math.min(
        MAX_USAGE_TOKEN_COUNT,
        (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
      )
    : undefined
  const contextWindowTokens = clampPosInt(knownContextWindow)
  return nonEmptyUsage({
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  })
}

function extractClaudeContextWindow(
  rawModelUsage: unknown,
  resolvedModel: string | null | undefined,
): number | undefined {
  if (!isRecord(rawModelUsage)) return undefined
  if (resolvedModel && isRecord(rawModelUsage[resolvedModel])) {
    const exact = clampPosInt(rawModelUsage[resolvedModel].contextWindow)
    if (exact !== undefined) return exact
  }
  const entries = Object.values(rawModelUsage)
  if (entries.length === 1 && isRecord(entries[0])) {
    return clampPosInt(entries[0].contextWindow)
  }
  // Multiple models (e.g., sub-model Haiku alongside primary model): match prefix or take largest known window only if resolvedModel matches.
  if (resolvedModel) {
    for (const [key, entry] of Object.entries(rawModelUsage)) {
      if (isRecord(entry) && (key.startsWith(resolvedModel) || resolvedModel.startsWith(key))) {
        const matched = clampPosInt(entry.contextWindow)
        if (matched !== undefined) return matched
      }
    }
  }
  return undefined
}

/**
 * Extracts turn-cumulative token totals, duration, and honest `contextWindow` from a Claude SDK `result` frame.
 * Never fabricates `contextWindowTokens` when absent.
 */
export function extractClaudeResultUsage(
  rawMessage: unknown,
  resolvedModel: string | null | undefined,
  lastAssistantContextUsed?: number,
): RunUsageMetrics | undefined {
  if (!isRecord(rawMessage)) return undefined
  const rawUsage = isRecord(rawMessage.usage) ? rawMessage.usage : undefined
  const inputTokens = rawUsage ? clampNonNegInt(rawUsage.input_tokens) : undefined
  const outputTokens = rawUsage ? clampNonNegInt(rawUsage.output_tokens) : undefined
  const cacheReadTokens = rawUsage ? clampNonNegInt(rawUsage.cache_read_input_tokens) : undefined
  const cacheWriteTokens = rawUsage
    ? clampNonNegInt(rawUsage.cache_creation_input_tokens)
    : undefined
  const durationMs = clampNonNegInt(rawMessage.duration_ms, MAX_USAGE_DURATION_MS)
  const contextWindowTokens = extractClaudeContextWindow(rawMessage.modelUsage, resolvedModel)
  const fallbackContextUsed =
    lastAssistantContextUsed !== undefined
      ? clampNonNegInt(lastAssistantContextUsed)
      : inputTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined
        ? Math.min(
            MAX_USAGE_TOKEN_COUNT,
            (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
          )
        : undefined
  return nonEmptyUsage({
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(fallbackContextUsed !== undefined ? { contextUsedTokens: fallbackContextUsed } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
}

/**
 * Extracts live context occupancy & turn totals from Codex App Server `thread/tokenUsage/updated`.
 * Supports both camelCase (`tokenUsage.last`/`total`/`modelContextWindow`) and snake_case wire shapes.
 */
export function extractCodexTokenUsage(rawParams: unknown): RunUsageMetrics | undefined {
  if (!isRecord(rawParams)) return undefined
  const container = isRecord(rawParams.tokenUsage)
    ? rawParams.tokenUsage
    : isRecord(rawParams.token_usage)
      ? rawParams.token_usage
      : rawParams

  const last = isRecord(container.last)
    ? container.last
    : isRecord(container.last_token_usage)
      ? container.last_token_usage
      : undefined
  const total = isRecord(container.total)
    ? container.total
    : isRecord(container.total_token_usage)
      ? container.total_token_usage
      : undefined

  const contextWindowTokens = clampPosInt(
    readNum(container, 'modelContextWindow', 'model_context_window', 'contextWindow'),
  )

  let contextUsedTokens: number | undefined
  if (last) {
    const lastInput = clampNonNegInt(readNum(last, 'inputTokens', 'input_tokens'))
    const lastCached = clampNonNegInt(
      readNum(last, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadInputTokens'),
    )
    const lastTotal = clampNonNegInt(readNum(last, 'totalTokens', 'total_tokens'))
    if (lastInput !== undefined || lastCached !== undefined) {
      contextUsedTokens = Math.min(MAX_USAGE_TOKEN_COUNT, (lastInput ?? 0) + (lastCached ?? 0))
    } else if (lastTotal !== undefined) {
      contextUsedTokens = lastTotal
    }
  }

  const sourceTotals = total ?? last
  const inputTokens = sourceTotals
    ? clampNonNegInt(readNum(sourceTotals, 'inputTokens', 'input_tokens'))
    : undefined
  const outputTokens = sourceTotals
    ? clampNonNegInt(readNum(sourceTotals, 'outputTokens', 'output_tokens'))
    : undefined
  const cacheReadTokens = sourceTotals
    ? clampNonNegInt(
        readNum(sourceTotals, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadInputTokens'),
      )
    : undefined

  return nonEmptyUsage({
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  })
}

/**
 * Extracts live context occupancy & optional token breakdowns from Antigravity ACP
 * `usage_update` notifications and `session/prompt` terminal `PromptResponse.usage` payloads.
 * Never fabricates `contextWindowTokens` when `size` is absent or non-positive.
 */
export function extractAgyUsageUpdate(rawUpdate: unknown): RunUsageMetrics | undefined {
  if (!isRecord(rawUpdate)) return undefined
  const contextUsedTokens = clampNonNegInt(
    readNum(rawUpdate, 'used', 'contextUsedTokens', 'context_used_tokens'),
  )
  const contextWindowTokens = clampPosInt(
    readNum(rawUpdate, 'size', 'contextWindowTokens', 'context_window_tokens', 'limit'),
  )
  const rawMetaCandidate: unknown = Reflect.get(rawUpdate, '_meta')
  const rawMeta = isRecord(rawMetaCandidate) ? rawMetaCandidate : undefined
  const nestedUsage = isRecord(rawUpdate.usage)
    ? rawUpdate.usage
    : rawMeta && isRecord(rawMeta.usage)
      ? rawMeta.usage
      : rawUpdate
  const inputTokens = clampNonNegInt(
    readNum(nestedUsage, 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'),
  )
  const rawOutputTokens = clampNonNegInt(
    readNum(nestedUsage, 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'),
  )
  const thoughtTokens = clampNonNegInt(
    readNum(nestedUsage, 'thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens'),
  )
  const totalTokens = clampNonNegInt(readNum(nestedUsage, 'totalTokens', 'total_tokens'))
  const cacheReadTokens = clampNonNegInt(
    readNum(
      nestedUsage,
      'cachedReadTokens',
      'cached_read_tokens',
      'cacheReadTokens',
      'cache_read_tokens',
      'cacheReadInputTokens',
      'cache_read_input_tokens',
      'cachedInputTokens',
      'cached_input_tokens',
    ),
  )
  const cacheWriteTokens = clampNonNegInt(
    readNum(
      nestedUsage,
      'cachedWriteTokens',
      'cached_write_tokens',
      'cacheWriteTokens',
      'cache_write_tokens',
      'cacheCreationInputTokens',
      'cache_creation_input_tokens',
    ),
  )
  // ACP `thoughtTokens` is emitted alongside `outputTokens` on thinking models; fold only when not already included in `totalTokens`.
  const outputTokens =
    rawOutputTokens !== undefined && thoughtTokens !== undefined
      ? totalTokens === undefined ||
        (inputTokens ?? 0) + rawOutputTokens + thoughtTokens <= totalTokens
        ? Math.min(MAX_USAGE_TOKEN_COUNT, rawOutputTokens + thoughtTokens)
        : rawOutputTokens
      : (rawOutputTokens ?? thoughtTokens)
  const durationMs = clampNonNegInt(
    readNum(nestedUsage, 'durationMs', 'duration_ms'),
    MAX_USAGE_DURATION_MS,
  )

  return nonEmptyUsage({
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  })
}
