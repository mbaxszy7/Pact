import { IPC_UUID_PATTERN } from '@pact/contracts/channels'

// Small checks for cloned DTOs consumed locally. Main owns RPC input validation.
export type Check = (value: unknown) => boolean

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && IPC_UUID_PATTERN.test(value)
export const integer =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
export const count = integer()
export const booleanValue: Check = (value) => typeof value === 'boolean'
export const oneOf =
  (...values: string[]): Check =>
  (value) =>
    typeof value === 'string' && values.includes(value)
export const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value)
export const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value)

// Compile the field list once. Require an explicit check even for each optional field.
export function fields<T>(
  checks: { [K in keyof T]-?: Check },
  strict = true,
): (value: unknown) => value is T {
  const entries = Object.entries<Check>(checks)
  return (value): value is T =>
    record(value) &&
    (!strict || Object.keys(value).every((key) => Object.hasOwn(checks, key))) &&
    entries.every(([key, check]) => check(value[key]))
}
