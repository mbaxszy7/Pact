import type {
  TerminalAckOutputInput,
  TerminalSummary,
  TerminalInputModes,
  TerminalSubscribeInput,
  TerminalReleaseProjectViewsInput,
  TerminalReleaseProjectViewsResult,
  TerminalPortRevokedNotice,
  TerminalSubscribeResult,
  TerminalUnsubscribeInput,
  TerminalUnsubscribeResult,
  TerminalOutputEvent,
  RpcResult,
  AppError,
} from '@pact/contracts'

import {
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  MAX_TERMINAL_OUTPUT_EVENT_BYTES,
  TERMINAL_ACK_MAX_BYTES,
  MAX_TERMINAL_TITLE_LENGTH,
  MAX_TOTAL_TERMINALS,
  MIN_TERMINAL_COLS,
  MAX_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  MAX_TERMINAL_ROWS,
} from '@pact/contracts/channels'
import { utf8ByteLength, jsonUtf8WithinBytes } from '@pact/contracts/utf8'

import {
  booleanValue,
  count,
  fields,
  integer,
  nullable,
  oneOf,
  optional,
  record,
  uuid,
  type Check,
} from './guards'

const text =
  (max: number): Check =>
  (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= max
const errorKey: Check = (value) =>
  typeof value === 'string' && value.length <= 96 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.test(value)
const errorParams: Check = (value) =>
  record(value) &&
  Object.keys(value).length <= 8 &&
  Object.entries(value).every(
    ([name, item]) =>
      /^[A-Za-z][A-Za-z0-9_]{0,31}$/u.test(name) &&
      (typeof item === 'boolean' ||
        Number.isFinite(item) ||
        (typeof item === 'string' && item.length <= 256)),
  )

const terminalIndex = integer(1, MAX_TOTAL_TERMINALS)
export const terminalSummary = fields<TerminalSummary>({
  id: uuid,
  projectId: uuid,
  index: terminalIndex,
  title: text(MAX_TERMINAL_TITLE_LENGTH),
  defaultTitleIndex: optional(terminalIndex),
  shell: text(256),
  cwd: text(4096),
  worktreeId: optional(nullable(uuid)),
  worktreeBranch: optional(nullable(text(255))),
  state: oneOf('starting', 'running', 'closing', 'unconfirmed', 'exited', 'error'),
  hasActiveChild: booleanValue,
  childCount: integer(0, 4096),
  foregroundCommand: optional(nullable(text(128))),
  lastCommand: optional(nullable(text(128))),
  exitCode: optional(nullable(integer(-0x7fffffff, 0x7fffffff))),
  exitSignal: optional(nullable(text(32))),
  errorMessage: optional(text(512)),
  errorMessageKey: optional(errorKey),
  errorMessageParams: optional(errorParams),
  cols: integer(MIN_TERMINAL_COLS, MAX_TERMINAL_COLS),
  rows: integer(MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS),
  seq: count,
  inputEpoch: integer(1),
  inputModes: fields<TerminalInputModes>({
    bracketedPaste: booleanValue,
    applicationCursor: booleanValue,
  }),
  remoteControlled: optional(booleanValue),
  controlRole: optional(oneOf('controller', 'observer')),
})

// Grant and subscribe intentionally have identical identity fields.
export const subscription = fields<TerminalSubscribeInput>({
  subscriptionId: uuid,
  terminalId: uuid,
})
export const unsubscribe = fields<TerminalUnsubscribeInput>({ subscriptionId: uuid })
export const releaseViews = fields<TerminalReleaseProjectViewsInput>({ projectId: uuid })
export const ack = fields<TerminalAckOutputInput>({
  subscriptionId: uuid,
  terminalId: uuid,
  ackedSeq: count,
  ackedBytes: integer(1, TERMINAL_ACK_MAX_BYTES),
})
export const revoked = fields<TerminalPortRevokedNotice>({
  subscriptionId: uuid,
  terminalId: uuid,
  reason: oneOf('stalled', 'worker_fault', 'navigation_aborted', 'utility_exited', 'closed'),
})
const output = fields<TerminalOutputEvent>({
  terminalId: uuid,
  projectId: uuid,
  seq: count,
  previousSeq: count,
  utf8Bytes: integer(1, MAX_TERMINAL_OUTPUT_CHUNK_BYTES),
  data: text(MAX_TERMINAL_OUTPUT_CHUNK_BYTES),
})
export function outputEvent(value: unknown): value is TerminalOutputEvent {
  return (
    output(value) &&
    utf8ByteLength(value.data) === value.utf8Bytes &&
    jsonUtf8WithinBytes(value, MAX_TERMINAL_OUTPUT_EVENT_BYTES)
  )
}

const yes: Check = (value) => value === true
export const subscribed = fields<TerminalSubscribeResult>({
  subscribed: yes,
  terminal: terminalSummary,
})
export const unsubscribed = fields<TerminalUnsubscribeResult>({ unsubscribed: yes })
export const released = fields<TerminalReleaseProjectViewsResult>({ released: yes })

export function checked<T>(check: (value: unknown) => value is T, value: unknown): T {
  if (!check(value)) throw new TypeError('Invalid terminal port message.')
  return value
}

const appError = fields<AppError>(
  {
    code: oneOf(
      'NOT_FOUND',
      'RATE_LIMITED',
      'VALIDATION',
      'PERMISSION_DENIED',
      'RUNTIME_UNAVAILABLE',
      'DATABASE_IN_USE',
      'DATABASE_INCOMPATIBLE',
      'DATABASE_BACKUP_FAILED',
      'DATABASE_MIGRATION_FAILED',
      'DATABASE_STORAGE_FAILED',
      'TIMEOUT',
      'CONFLICT',
      'AGENT_CAPACITY',
      'CONTEXT_TOO_LARGE',
      'CONTEXT_UNAVAILABLE',
      'NATIVE_CONTEXT_RECOVERY_REQUIRED',
      'NATIVE_CONTEXT_CHECK_FAILED',
      'VALIDATION_ERROR',
      'COMMENT_LIMIT',
      'WORKSPACE_BUSY',
      'WORKSPACE_CONFLICT',
      'WORKSPACE_UNDO_UNAVAILABLE',
      'WORKSPACE_RECOVERY_REQUIRED',
      'UNCERTAIN',
      'INTERNAL',
    ),
    message: (value) => typeof value === 'string',
    remoteFailure: optional(
      oneOf('connection_unavailable', 'connection_lost', 'incompatible', 'invalid_response'),
    ),
    messageKey: optional(errorKey),
    messageParams: optional(errorParams),
  },
  false,
)

export function terminalResult<T>(
  check: (value: unknown) => value is T,
  raw: unknown,
): RpcResult<T> {
  if (record(raw)) {
    if (raw.ok === true && check(raw.value)) return { ok: true, value: raw.value }
    if (raw.ok === false && appError(raw.error)) {
      const { code, message, remoteFailure, messageKey, messageParams } = raw.error
      return {
        ok: false,
        error: {
          code,
          message,
          ...(remoteFailure && { remoteFailure }),
          ...(messageKey && { messageKey }),
          ...(messageParams && { messageParams }),
        },
      }
    }
  }
  throw new TypeError('Invalid terminal port response.')
}
