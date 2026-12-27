import { z } from 'zod'

import { projectImageMimeTypeSchema } from './local-image-path.js'

export const PROJECT_FILE_PREVIEW_BYTES = 1024 * 1024
export const PROJECT_HTML_FILE_PREVIEW_BYTES = 4 * 1024 * 1024
export const PROJECT_HTML_FILE_PREVIEW_JSON_BYTES = 5 * 1024 * 1024
export const PROJECT_IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024
export const PROJECT_IMAGE_STREAM_BYTES = 32 * 1024 * 1024
export const PROJECT_IMAGE_INSPECT_HEADER_BYTES = 256 * 1024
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
export const directoryFileOperationInputSchema = z
  .strictObject({
    operation: z.enum(['preview', 'imagePreview', 'imageInspect', 'listDirectory']),
    rootPath: z.string().min(1).max(4096),
    rootDevice: z.string().regex(/^\d{1,40}$/u),
    rootInode: z.string().regex(/^\d{1,40}$/u),
    directories: z.array(previewComponent).max(MAX_DIRECTORY_DEPTH),
    name: previewComponent.optional(),
    deadlineAt: z.number().int().positive(),
    maxBytes: z.number().int().positive().max(PROJECT_IMAGE_STREAM_BYTES).optional(),
    forbidSymlinks: z.boolean().optional(),
    allowBinaryFallback: z.boolean().optional(),
    fallbackToInspect: z.boolean().optional(),
    externalTargetPath: z.string().min(1).max(4096).optional(),
    blockedExternalRoots: z.array(z.string().min(1).max(4096)).max(16).optional(),
    remoteRestricted: z.boolean().optional(),
    repoPrefix: z.string().max(4096).optional(),
    listDirectoryCursor: z.string().min(1).max(255).optional(),
    listDirectoryLimit: z.number().int().min(1).max(500).optional(),
  })
  .refine((value) => value.operation === 'listDirectory' || value.name !== undefined, {
    message: 'A target file name is required for file operations.',
    path: ['name'],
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
    resolvedPath: z.string().min(1).max(4096).optional(),
    preview: z
      .strictObject({
        content: z.string().max(PROJECT_HTML_FILE_PREVIEW_BYTES),
        updatedAt: z.string().datetime(),
        htmlDocument: z.boolean().optional(),
      })
      .refine(
        (value) =>
          value.content.length <=
          (value.htmlDocument ? PROJECT_HTML_FILE_PREVIEW_BYTES : PROJECT_FILE_PREVIEW_BYTES),
        { message: 'Preview content exceeds the allowed size limit.', path: ['content'] },
      )
      .optional(),
    binary: z
      .strictObject({
        byteLength: z.number().int().nonnegative(),
        extension: z.string().max(32),
        updatedAt: z.string().datetime(),
      })
      .optional(),
    imagePreview: z
      .strictObject({
        relativePath: z.string().min(1).max(4096),
        mimeType: projectImageMimeTypeSchema,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        dataBase64: z.string().min(1).max(PROJECT_IMAGE_PREVIEW_BASE64_BYTES),
        mtimeNs: z
          .string()
          .regex(/^\d{1,40}$/u)
          .optional(),
        ctimeNs: z
          .string()
          .regex(/^\d{1,40}$/u)
          .optional(),
      })
      .optional(),
    imageInspect: z
      .strictObject({
        relativePath: z.string().min(1).max(4096),
        canonicalPath: z.string().min(1).max(4096),
        mimeType: projectImageMimeTypeSchema,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        mtimeNs: z.string().regex(/^\d{1,40}$/u),
        ctimeNs: z.string().regex(/^\d{1,40}$/u),
      })
      .optional(),
    directoryListing: z
      .strictObject({
        entries: z
          .array(
            z.strictObject({
              name: z.string().min(1).max(255),
              kind: z.enum(['directory', 'file']),
              size: z.number().int().nonnegative().optional(),
            }),
          )
          .max(500),
        nextCursor: z.string().min(1).max(255).nullable(),
        truncated: z.boolean(),
      })
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'PATH_CHANGED',
      'UNSUPPORTED',
      'TOO_LARGE',
      'IO',
      'CANCELLED',
      'PERMISSION_DENIED',
    ]),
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
