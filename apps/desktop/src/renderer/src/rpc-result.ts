import type { AppError, RpcResult } from '@pact/contracts'

export class RpcError extends Error {
  readonly code: AppError['code']

  constructor(error: AppError) {
    super(error.message)
    this.code = error.code
  }
}

export function unwrapRpcResult<T>(result: RpcResult<T>): T {
  if (!result.ok) throw new RpcError(result.error)
  return result.value
}
