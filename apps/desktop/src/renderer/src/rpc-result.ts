import type { AppError, RemoteFailure, RpcResult } from '@pact/contracts'

export class RpcError extends Error {
  readonly code: AppError['code']
  readonly remoteFailure?: AppError['remoteFailure']
  readonly messageKey?: AppError['messageKey']
  readonly messageParams?: AppError['messageParams']

  constructor(error: AppError) {
    super(error.message)
    this.code = error.code
    if (error.remoteFailure !== undefined) this.remoteFailure = error.remoteFailure
    if (error.messageKey !== undefined) this.messageKey = error.messageKey
    if (error.messageParams !== undefined) this.messageParams = error.messageParams
  }
}

export function getRemoteFailure(error: unknown): RemoteFailure | undefined {
  if (!error || typeof error !== 'object') return undefined
  const value = Reflect.get(error, 'remoteFailure')
  switch (value) {
    case 'connection_unavailable':
    case 'connection_lost':
    case 'incompatible':
    case 'invalid_response':
      return value
    default:
      return undefined
  }
}

export function isRemoteConnectionFailure(error: unknown): boolean {
  const failure = getRemoteFailure(error)
  return failure === 'connection_unavailable' || failure === 'connection_lost'
}

export function isRemoteIncompatibleError(error: unknown): boolean {
  return getRemoteFailure(error) === 'incompatible'
}

export function isRemoteInvalidResponseError(error: unknown): boolean {
  return getRemoteFailure(error) === 'invalid_response'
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

function resolveRemoteFailureMessage(
  error: unknown,
  tKey: (key: string, params?: Record<string, string | number | boolean>) => string | undefined,
): string | undefined {
  const remoteFailure = getRemoteFailure(error)
  if (!remoteFailure) return undefined
  const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
  if (
    code === 'UNCERTAIN' &&
    (remoteFailure === 'connection_lost' || remoteFailure === 'invalid_response')
  ) {
    return tKey('remote_control.error.uncertain_write')
  }
  if (remoteFailure === 'connection_unavailable') {
    return tKey('remote_control.error.connection_unavailable')
  }
  if (remoteFailure === 'connection_lost') {
    return tKey('remote_control.error.connection_lost')
  }
  if (remoteFailure === 'incompatible') {
    return tKey('remote_control.error.incompatible')
  }
  if (remoteFailure === 'invalid_response') {
    return tKey('remote_control.error.invalid_response')
  }
  return undefined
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
    const remoteMessage = resolveRemoteFailureMessage(error, tKey)
    if (remoteMessage !== undefined) return remoteMessage
    if (typeof code === 'string' && options?.codeFallbacks) {
      const codeFallback = Reflect.get(options.codeFallbacks, code)
      if (typeof codeFallback === 'string' && codeFallback.length > 0) return codeFallback
    }
    if (code === 'UNCERTAIN') {
      const uncertainMessage = tKey('remote_control.error.uncertain_write')
      if (uncertainMessage !== undefined) return uncertainMessage
    }
    if (typeof message === 'string' && message.trim().length > 0) return message
  }
  return fallback
}
