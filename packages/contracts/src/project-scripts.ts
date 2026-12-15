import { z } from 'zod'

import { terminalSummarySchema } from './terminal.js'

export const MAX_PROJECT_SCRIPTS = 16
export const MAX_PROJECT_SCRIPT_NAME_CHARS = 48
export const MAX_PROJECT_SCRIPT_COMMAND_CHARS = 1_024
export const MAX_PROJECT_SCRIPT_TAIL_BYTES = 8 * 1024
export const MAX_PACKAGE_JSON_PREVIEW_SCRIPTS = 64

export const PROJECT_SCRIPT_ICONS = ['play', 'test', 'lint', 'build', 'configure', 'debug'] as const

export const projectScriptIconSchema = z.enum(PROJECT_SCRIPT_ICONS)
export type ProjectScriptIcon = z.infer<typeof projectScriptIconSchema>

export const projectScriptNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_PROJECT_SCRIPT_NAME_CHARS)
  .regex(/^[^\p{Cc}]+$/u, 'Script name cannot contain control characters.')

export const projectScriptCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_PROJECT_SCRIPT_COMMAND_CHARS)
  .refine(
    (value) => !/[\0\r\n]/u.test(value),
    'Script command must be a single line without null or newline characters.',
  )

export const projectScriptSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: projectScriptNameSchema,
  command: projectScriptCommandSchema,
  icon: projectScriptIconSchema,
  sortOrder: z.number().int().nonnegative(),
  lastUsedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ProjectScript = z.infer<typeof projectScriptSchema>

export const projectScriptsListInputSchema = z.strictObject({
  projectId: z.string().uuid(),
})
export type ProjectScriptsListInput = z.infer<typeof projectScriptsListInputSchema>

export const projectScriptsListResultSchema = z.strictObject({
  projectId: z.string().uuid(),
  scripts: z.array(projectScriptSchema).max(MAX_PROJECT_SCRIPTS),
})
export type ProjectScriptsListResult = z.infer<typeof projectScriptsListResultSchema>

export const projectScriptSaveInputSchema = z.strictObject({
  id: z.string().uuid().optional(),
  projectId: z.string().uuid(),
  name: projectScriptNameSchema,
  command: projectScriptCommandSchema,
  icon: projectScriptIconSchema.default('play'),
  sortOrder: z.number().int().nonnegative().max(1_000).optional(),
})
export type ProjectScriptSaveInput = z.infer<typeof projectScriptSaveInputSchema>

export const projectScriptDeleteInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  scriptId: z.string().uuid(),
})
export type ProjectScriptDeleteInput = z.infer<typeof projectScriptDeleteInputSchema>

export const projectScriptDeleteResultSchema = z.strictObject({
  deleted: z.boolean(),
  scripts: z.array(projectScriptSchema).max(MAX_PROJECT_SCRIPTS),
})
export type ProjectScriptDeleteResult = z.infer<typeof projectScriptDeleteResultSchema>

export const projectScriptReorderInputSchema = z
  .strictObject({
    projectId: z.string().uuid(),
    orderedIds: z.array(z.string().uuid()).max(MAX_PROJECT_SCRIPTS),
  })
  .refine(
    (input) => new Set(input.orderedIds).size === input.orderedIds.length,
    'Ordered script IDs must be unique.',
  )
export type ProjectScriptReorderInput = z.infer<typeof projectScriptReorderInputSchema>

export const packageJsonScriptPreviewSchema = z.strictObject({
  name: z.string().min(1).max(120),
  command: z.string().min(1).max(MAX_PROJECT_SCRIPT_COMMAND_CHARS),
  suggestedIcon: projectScriptIconSchema,
})
export type PackageJsonScriptPreview = z.infer<typeof packageJsonScriptPreviewSchema>

export const projectScriptPackageJsonPreviewInputSchema = z.strictObject({
  projectId: z.string().uuid(),
})
export type ProjectScriptPackageJsonPreviewInput = z.infer<
  typeof projectScriptPackageJsonPreviewInputSchema
>

export const projectScriptPackageJsonPreviewResultSchema = z.strictObject({
  projectId: z.string().uuid(),
  found: z.boolean(),
  packageManager: z.enum(['pnpm', 'yarn', 'bun', 'npm']),
  scripts: z.array(packageJsonScriptPreviewSchema).max(MAX_PACKAGE_JSON_PREVIEW_SCRIPTS),
})
export type ProjectScriptPackageJsonPreviewResult = z.infer<
  typeof projectScriptPackageJsonPreviewResultSchema
>

export const projectScriptRunInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  scriptId: z.string().uuid(),
  expectedUpdatedAt: z.string().datetime().optional(),
  sessionId: z.string().uuid().optional(),
  target: z.enum(['session_workspace', 'main_directory']).optional(),
  cols: z.number().int().min(2).max(400).optional(),
  rows: z.number().int().min(1).max(160).optional(),
})
export type ProjectScriptRunInput = z.infer<typeof projectScriptRunInputSchema>

export const projectScriptRunResultSchema = z.strictObject({
  script: projectScriptSchema,
  terminal: terminalSummarySchema,
  reusedTerminal: z.boolean(),
})
export type ProjectScriptRunResult = z.infer<typeof projectScriptRunResultSchema>

export const terminalTailReadInputSchema = z.strictObject({
  terminalId: z.string().uuid(),
  maxBytes: z.number().int().min(256).max(MAX_PROJECT_SCRIPT_TAIL_BYTES).optional(),
})
export type TerminalTailReadInput = z.infer<typeof terminalTailReadInputSchema>

export const terminalTailReadResultSchema = z.strictObject({
  terminalId: z.string().uuid(),
  text: z.string(),
  truncated: z.boolean(),
  exitCode: z.number().int().nullable(),
})
export type TerminalTailReadResult = z.infer<typeof terminalTailReadResultSchema>
