import { z } from 'zod'

export const PERSISTABLE_EXTERNAL_EDITOR_IDS = [
  'cursor',
  'vscode',
  'vscode-insiders',
  'antigravity',
  'zed',
  'windsurf',
  'idea',
  'webstorm',
] as const

export const EXTERNAL_EDITOR_IDS = [...PERSISTABLE_EXTERNAL_EDITOR_IDS, 'file-manager'] as const

export const persistableExternalEditorIdSchema = z.enum(PERSISTABLE_EXTERNAL_EDITOR_IDS)
export type PersistableExternalEditorId = z.infer<typeof persistableExternalEditorIdSchema>

export const externalEditorIdSchema = z.enum(EXTERNAL_EDITOR_IDS)
export type ExternalEditorId = z.infer<typeof externalEditorIdSchema>

export const EXTERNAL_EDITOR_MAX_LINE = 10_000_000
export const EXTERNAL_EDITOR_MAX_COLUMN = 1_000_000

const externalEditorRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    if (value.includes('\0') || /[\r\n]/u.test(value)) return false
    if (value.startsWith('-')) return false
    if (/^file:\/\//iu.test(value)) return false
    if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/u.test(value)) return false
    const segments = value.split(/[\\/]/u)
    return !segments.some((segment) => segment === '..')
  }, 'Target file path must be a safe workspace-relative path.')

export const externalEditorTargetRootInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  sessionId: z.string().uuid().optional(),
  worktreeId: z.string().uuid().optional(),
})
export type ExternalEditorTargetRootInput = z.infer<typeof externalEditorTargetRootInputSchema>

export const externalEditorTargetRootResultSchema = z.strictObject({
  projectId: z.string().uuid(),
  projectDirectoryPath: z.string().min(1).max(32_768),
  directoryPath: z.string().min(1).max(32_768),
  worktreeId: z.string().uuid().nullable(),
})
export type ExternalEditorTargetRootResult = z.infer<typeof externalEditorTargetRootResultSchema>

export const externalEditorEntrySchema = z.strictObject({
  id: externalEditorIdSchema,
  name: z.string().min(1).max(64),
  available: z.boolean(),
})
export type ExternalEditorEntry = z.infer<typeof externalEditorEntrySchema>

export const externalEditorListInputSchema = z.strictObject({
  refresh: z.boolean().optional(),
})
export type ExternalEditorListInput = z.infer<typeof externalEditorListInputSchema>

export const externalEditorListResultSchema = z.strictObject({
  editors: z.array(externalEditorEntrySchema).max(EXTERNAL_EDITOR_IDS.length),
  preferredEditor: persistableExternalEditorIdSchema.nullable(),
  preferenceStatus: z.enum(['known', 'unknown']),
  platform: z.string().min(1).max(32),
})
export type ExternalEditorListResult = z.infer<typeof externalEditorListResultSchema>

export const externalEditorOpenInputSchema = z
  .strictObject({
    editorId: externalEditorIdSchema,
    projectId: z.string().uuid(),
    sessionId: z.string().uuid().optional(),
    worktreeId: z.string().uuid().optional(),
    targetKind: z.enum(['directory', 'file']),
    relativePath: externalEditorRelativePathSchema.optional(),
    line: z.number().int().min(1).max(EXTERNAL_EDITOR_MAX_LINE).optional(),
    column: z.number().int().min(1).max(EXTERNAL_EDITOR_MAX_COLUMN).optional(),
    persistPreference: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.targetKind === 'directory'
        ? input.relativePath === undefined && input.line === undefined && input.column === undefined
        : input.relativePath !== undefined,
    {
      message: 'Directory launches forbid file paths/lines; file launches require a relative path.',
    },
  )
  .refine((input) => input.column === undefined || input.line !== undefined, {
    message: 'Column navigation requires a line number.',
    path: ['column'],
  })
export type ExternalEditorOpenInput = z.infer<typeof externalEditorOpenInputSchema>

export const externalEditorOpenResultSchema = z.strictObject({
  opened: z.literal(true),
  editorId: externalEditorIdSchema,
  preferredEditor: persistableExternalEditorIdSchema.nullable(),
  preferenceStatus: z.enum(['persisted', 'unchanged', 'unknown']),
  locationDegraded: z.boolean().optional(),
})
export type ExternalEditorOpenResult = z.infer<typeof externalEditorOpenResultSchema>

export const preferredEditorUpdateInputSchema = z.strictObject({
  editorId: persistableExternalEditorIdSchema.nullable(),
})
export type PreferredEditorUpdateInput = z.infer<typeof preferredEditorUpdateInputSchema>
