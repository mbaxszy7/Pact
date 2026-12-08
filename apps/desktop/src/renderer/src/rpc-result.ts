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
