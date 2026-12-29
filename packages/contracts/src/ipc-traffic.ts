import { z } from 'zod'

import {
  IPC_TRAFFIC_COVERAGE,
  IPC_TRAFFIC_ISSUES,
  IPC_TRAFFIC_UNIT,
  IPC_TRAFFIC_OWNER_CATEGORIES,
} from './channels.js'

export { IPC_TRAFFIC_UNIT, IPC_TRAFFIC_OWNER_CATEGORIES } from './channels.js'

export const ipcTrafficOwnerSchema = z.enum([
  'renderer-bridge',
  'main-utility',
  'main-directory',
  'utility-markdown',
  'utility-image',
  'utility-native-json',
  'utility-native-fork',
  'utility-terminal',
  'main-diagnostic-log',
  'renderer-monaco',
  'renderer-terminal-port',
])
export const ipcTrafficCategorySchema = z.enum([
  'renderer-main.invoke',
  'main-renderer.reply',
  'renderer-main.send',
  'main-renderer.event',
  'main-utility.request',
  'utility-main.reply',
  'utility-main.event',
  'main-utility.control',
  'utility-main.control',
  'main-directory.request',
  'directory-main.reply',
  'utility-markdown.request',
  'markdown-utility.reply',
  'utility-image.init',
  'image-utility.reply',
  'utility-native-json.init',
  'native-json-utility.reply',
  'utility-native-fork.init',
  'utility-native-fork.control',
  'native-fork-utility.reply',
  'utility-terminal.request',
  'terminal-utility.reply',
  'main-diagnostic-log.init',
  'main-diagnostic-log.request',
  'diagnostic-log-main.reply',
  'renderer-monaco.request',
  'monaco-renderer.reply',
  'utility-renderer.terminal-output',
  'renderer-utility.terminal-ack',
])
export type IpcTrafficCategory = z.infer<typeof ipcTrafficCategorySchema>
export const ipcTrafficIssueSchema = z.enum(IPC_TRAFFIC_ISSUES)
export type IpcTrafficIssue = z.infer<typeof ipcTrafficIssueSchema>
export const ipcTrafficMeasurementSchema = z
  .strictObject({
    complete: z.boolean(),
    jsonBytes: z
      .number()
      .int()
      .min(0)
      .max(128 * 1024 * 1024),
    binaryBytes: z
      .number()
      .int()
      .min(0)
      .max(128 * 1024 * 1024),
    totalBytes: z
      .number()
      .int()
      .min(0)
      .max(128 * 1024 * 1024),
    reason: ipcTrafficIssueSchema.optional(),
  })
  .refine(
    (value) =>
      value.totalBytes === value.jsonBytes + value.binaryBytes &&
      (value.complete ? value.reason === undefined : value.reason !== undefined),
  )
export type IpcTrafficMeasurement = z.infer<typeof ipcTrafficMeasurementSchema>
export const monacoIpcObservationSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('message'),
    unit: z.literal(IPC_TRAFFIC_UNIT),
    category: z.enum(['renderer-monaco.request', 'monaco-renderer.reply']),
    measurement: ipcTrafficMeasurementSchema,
  }),
  z.strictObject({
    type: z.enum(['created', 'termination-requested', 'transport-error']),
    unit: z.literal(IPC_TRAFFIC_UNIT),
  }),
])
export type MonacoIpcObservation = z.infer<typeof monacoIpcObservationSchema>
export const ipcTrafficUncoveredSchema = z.enum(IPC_TRAFFIC_COVERAGE.map(([hop]) => hop))
const ipcTrafficCountsSchema = z
  .strictObject({
    messages: z.number().int().min(0).max(1_000_000),
    incompleteMessages: z.number().int().min(0).max(1_000_000),
    jsonBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    binaryBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    totalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .refine(
    (value) =>
      value.totalBytes === value.jsonBytes + value.binaryBytes &&
      value.incompleteMessages <= value.messages,
  )
export const ipcTrafficOwnerSnapshotSchema = z
  .strictObject({
    owner: ipcTrafficOwnerSchema,
    epoch: z.uuid().nullable(),
    transportEpoch: z.number().int().min(1).max(64),
    startedTransports: z.number().int().min(0).max(1_000_000),
    settledTransports: z.number().int().min(0).max(1_000_000),
    activeTransports: z.number().int().min(0).max(64),
    highWaterTransports: z.number().int().min(0).max(64),
    complete: z.boolean(),
    issues: z.array(ipcTrafficIssueSchema).max(19),
    counters: z
      .array(
        z.strictObject({
          category: ipcTrafficCategorySchema,
          business: ipcTrafficCountsSchema,
          control: ipcTrafficCountsSchema,
        }),
      )
      .max(5),
  })
  .refine(
    (value) =>
      new Set(value.counters.map((row) => row.category)).size === value.counters.length &&
      value.counters.length === IPC_TRAFFIC_OWNER_CATEGORIES[value.owner].length &&
      value.counters.every((row) =>
        (IPC_TRAFFIC_OWNER_CATEGORIES[value.owner] as readonly string[]).includes(row.category),
      ) &&
      new Set(value.issues).size === value.issues.length &&
      value.startedTransports - value.settledTransports === value.activeTransports &&
      value.highWaterTransports >= value.activeTransports &&
      Number.isSafeInteger(
        value.counters.reduce(
          (total, row) => total + row.business.totalBytes + row.control.totalBytes,
          0,
        ),
      ) &&
      (!value.complete ||
        (value.epoch !== null &&
          value.issues.length === 0 &&
          value.counters.every(
            (row) => row.business.incompleteMessages === 0 && row.control.incompleteMessages === 0,
          ))),
  )
export type IpcTrafficOwnerSnapshot = z.infer<typeof ipcTrafficOwnerSnapshotSchema>
export const ipcTrafficSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    unit: z.literal(IPC_TRAFFIC_UNIT),
    complete: z.boolean(),
    owners: z.array(ipcTrafficOwnerSnapshotSchema).max(11),
    uncovered: z.array(ipcTrafficUncoveredSchema).max(11),
  })
  .refine(
    (value) =>
      new Set(value.owners.map((owner) => owner.owner)).size === value.owners.length &&
      new Set(value.uncovered).size === value.uncovered.length &&
      Number.isSafeInteger(
        value.owners.reduce(
          (total, owner) =>
            total +
            owner.counters.reduce(
              (bytes, row) => bytes + row.business.totalBytes + row.control.totalBytes,
              0,
            ),
          0,
        ),
      ) &&
      (!value.complete ||
        (value.owners.length === 11 &&
          value.uncovered.length === 0 &&
          value.owners.every((owner) => owner.complete))),
  )
export type IpcTraffic = z.infer<typeof ipcTrafficSchema>
