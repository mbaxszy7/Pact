import type { AppError, RpcResult } from '@pact/contracts'

export class RpcError extends Error {
  readonly code: AppError['code']
  readonly messageKey?: AppError['messageKey']
  readonly messageParams?: AppError['messageParams']

  constructor(error: AppError) {
    super(error.message)
    this.code = error.code
    if (error.messageKey !== undefined) this.messageKey = error.messageKey
    if (error.messageParams !== undefined) this.messageParams = error.messageParams
  }
}

export function unwrapRpcResult<T>(result: RpcResult<T>): T {
  if (!result.ok) throw new RpcError(result.error)
  return result.value
}

function toMessageParams(value: unknown): Record<string, string | number | boolean> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const params: Record<string, string | number | boolean> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
      params[key] = entry
    }
  }
  return params
}

export function formatLocalizedError(
  error: unknown,
  tKey: (key: string, params?: Record<string, string | number | boolean>) => string | undefined,
  fallback: string,
  options?: {
    readonly codeFallbacks?: Partial<Record<AppError['code'], string>> | undefined
  },
): string {
  if (error && typeof error === 'object') {
    const messageKey = Reflect.get(error, 'messageKey')
    const messageParams = Reflect.get(error, 'messageParams')
    const code = Reflect.get(error, 'code')
    const message = Reflect.get(error, 'message')
    if (typeof messageKey === 'string') {
      const resolved = tKey(messageKey, toMessageParams(messageParams))
      if (resolved !== undefined) return resolved
    }
    if (typeof code === 'string' && options?.codeFallbacks) {
      const codeFallback = Reflect.get(options.codeFallbacks, code)
      if (typeof codeFallback === 'string' && codeFallback.length > 0) return codeFallback
    }
    if (typeof message === 'string' && message.trim().length > 0) return message
  }
  return fallback
}
