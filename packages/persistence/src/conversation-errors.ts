export class RunOperationConflictError extends Error {
  readonly messageKey: string | undefined
  constructor(message?: string, options?: ErrorOptions & { messageKey?: string }) {
    super(message, options)
    this.messageKey = options?.messageKey
  }
}
