import { z } from 'zod'

export const PROJECT_FILE_PREVIEW_BYTES = 1024 * 1024
export const PROJECT_IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024
export const PROJECT_IMAGE_PREVIEW_BASE64_BYTES = Math.ceil(PROJECT_IMAGE_PREVIEW_BYTES / 3) * 4
export const PROJECT_FILE_PREVIEW_TIMEOUT_MS = 5_000
export const MAX_DIRECTORY_DEPTH = 128
export const MAX_DIRECTORY_REQUEST_BYTES = 64 * 1024

const previewComponent = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) => value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\0'),
    'Invalid preview file-name component.',
  )
export const directoryFileOperationInputSchema = z.strictObject({
  operation: z.enum(['preview', 'imagePreview']),
  rootPath: z.string().min(1).max(4096),
  rootDevice: z.string().regex(/^\d{1,40}$/u),
  rootInode: z.string().regex(/^\d{1,40}$/u),
  directories: z.array(previewComponent).max(MAX_DIRECTORY_DEPTH),
  name: previewComponent,
  deadlineAt: z.number().int().positive(),
})
export type DirectoryFileOperationInput = z.infer<typeof directoryFileOperationInputSchema>

export const directoryFileOperationResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    existed: z.boolean(),
    hash: z
      .string()
      .regex(/^[a-f\d]{64}$/u)
      .nullable(),
    bytes: z.number().int().nonnegative(),
    mode: z.number().int().nonnegative(),
    device: z
      .string()
      .regex(/^\d{1,40}$/u)
      .optional(),
    inode: z
      .string()
      .regex(/^\d{1,40}$/u)
      .optional(),
    preview: z
      .strictObject({
        content: z.string().max(PROJECT_FILE_PREVIEW_BYTES),
        updatedAt: z.string().datetime(),
      })
      .optional(),
    imagePreview: z
      .strictObject({
        relativePath: z.string().min(1).max(4096),
        mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        dataBase64: z.string().min(1).max(PROJECT_IMAGE_PREVIEW_BASE64_BYTES),
      })
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['PATH_CHANGED', 'UNSUPPORTED', 'TOO_LARGE', 'IO', 'CANCELLED']),
    message: z.string().max(1024),
  }),
])
export type DirectoryFileOperationResult = z.infer<typeof directoryFileOperationResultSchema>

export const directoryFileOperationMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('workspace.directory.request'),
    requestId: z.string().uuid(),
    input: directoryFileOperationInputSchema,
  }),
  z.strictObject({ type: z.literal('workspace.directory.cancel'), requestId: z.string().uuid() }),
  z.strictObject({
    type: z.literal('workspace.directory.response'),
    requestId: z.string().uuid(),
    result: directoryFileOperationResultSchema,
  }),
])
export type DirectoryFileOperationMessage = z.infer<typeof directoryFileOperationMessageSchema>
