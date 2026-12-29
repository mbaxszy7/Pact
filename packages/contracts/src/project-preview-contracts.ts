import { z } from 'zod'

import {
  PROJECT_IMAGE_PREVIEW_BYTES,
  PROJECT_IMAGE_STREAM_BYTES,
} from './directory-file-operations.js'
import { projectImageMimeTypeSchema } from './local-image-path.js'
import { jsonUtf8WithinBytes } from './utf8.js'
import { WORKSPACE_PREVIEW_BYTES } from './workspace-changes.js'

export const projectPreviewSourceKindSchema = z.enum(['current', 'main', 'worktree', 'external'])
export type ProjectPreviewSourceKind = z.infer<typeof projectPreviewSourceKindSchema>

export const projectPreviewRootScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('main') }),
  z.strictObject({ kind: z.literal('worktree'), worktreeId: z.string().uuid() }),
])
export type ProjectPreviewRootScope = z.infer<typeof projectPreviewRootScopeSchema>

export const projectFileReadInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    path: z.string().min(1).max(4096),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
    workspaceOnly: z.boolean().optional(),
    allowBinaryFallback: z.boolean().optional(),
    rootScope: projectPreviewRootScopeSchema.optional(),
    backgroundCheck: z.boolean().optional(),
    requestId: z.string().uuid().optional(),
  })
  .refine(
    (input) =>
      input.lineStart === undefined ||
      input.lineEnd === undefined ||
      input.lineEnd >= input.lineStart,
    { message: 'Line range is invalid.', path: ['lineEnd'] },
  )
export type ProjectFileReadInput = z.infer<typeof projectFileReadInputSchema>

export const projectFileSchema = z.strictObject({
  sessionId: z.string().uuid(),
  relativePath: z.string().min(1),
  anchorPath: z
    .string()
    .min(1)
    .max(4096)
    .refine((path) => !path.includes('\\'), {
      message: 'File comment paths must use project-relative forward slashes.',
    })
    .optional(),
  absolutePath: z.string().min(1).optional(),
  isExternal: z.boolean().optional(),
  sourceKind: projectPreviewSourceKindSchema.optional(),
  sourceWorktreeId: z.string().uuid().optional(),
  sourceRelativePath: z.string().min(1).max(4096).optional(),
  binaryFallback: z
    .strictObject({
      byteLength: z.number().int().nonnegative(),
      extension: z.string().max(32),
    })
    .optional(),
  content: z.string(),
  contentHash: z.string().regex(/^[a-f\d]{64}$/iu),
  lineCount: z.number().int().nonnegative(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  updatedAt: z.string().datetime(),
})
export type ProjectFile = z.infer<typeof projectFileSchema>

export const MAX_PROJECT_IMAGE_BYTES = PROJECT_IMAGE_PREVIEW_BYTES
export const MAX_PROJECT_IMAGE_STREAM_BYTES = PROJECT_IMAGE_STREAM_BYTES

export const projectImageReadInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  literalPath: z.boolean().optional(),
  rootScope: projectPreviewRootScopeSchema.optional(),
  metadataOnly: z.boolean().optional(),
  requestId: z.string().uuid().optional(),
})
export type ProjectImageReadInput = z.infer<typeof projectImageReadInputSchema>

export const projectImageStreamGrantMetaSchema = z.strictObject({
  canonicalPath: z.string().min(1).max(4096),
  device: z.string().regex(/^\d{1,40}$/u),
  inode: z.string().regex(/^\d{1,40}$/u),
  byteLength: z.number().int().positive().max(MAX_PROJECT_IMAGE_STREAM_BYTES),
  mtimeNs: z.string().regex(/^\d{1,40}$/u),
  ctimeNs: z.string().regex(/^\d{1,40}$/u),
  mimeType: projectImageMimeTypeSchema,
})
export type ProjectImageStreamGrantMeta = z.infer<typeof projectImageStreamGrantMetaSchema>

export const projectImageMediaLeaseSchema = z.strictObject({
  kind: z.enum(['inline', 'leased']),
  resourceId: z.string().min(1).max(128).optional(),
  residentBytes: z.number().int().nonnegative().max(PROJECT_IMAGE_STREAM_BYTES),
  connectionBound: z.boolean(),
})
export type ProjectImageMediaLease = z.infer<typeof projectImageMediaLeaseSchema>

export function isConnectionBoundProjectImage(image: {
  readonly mediaUrl?: string | undefined
  readonly mediaLease?: ProjectImageMediaLease | undefined
}): boolean {
  return image.mediaLease?.connectionBound ?? Boolean(image.mediaUrl)
}

export function getProjectImageResidentBytes(image: {
  readonly mediaUrl?: string | undefined
  readonly dataUrl?: string | undefined
  readonly mediaLease?: ProjectImageMediaLease | undefined
}): number {
  return image.mediaLease?.residentBytes ?? image.dataUrl?.length ?? image.mediaUrl?.length ?? 0
}

const desktopImageUrlSchema = z
  .string()
  .regex(/^pact-media:\/\/image\/[a-f0-9-]{36}(?:\?rev=[A-Za-z0-9:._%-]{1,160})?$/u)

const projectImageTransportShape = {
  sessionId: z.string().uuid(),
  relativePath: z.string().min(1).max(4096),
  absolutePath: z.string().min(1).max(4096).optional(),
  isExternal: z.boolean().optional(),
  sourceKind: projectPreviewSourceKindSchema.optional(),
  sourceWorktreeId: z.string().uuid().optional(),
  sourceRelativePath: z.string().min(1).max(4096).optional(),
  mimeType: projectImageMimeTypeSchema,
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  byteLength: z.number().int().positive().max(MAX_PROJECT_IMAGE_STREAM_BYTES),
  revision: z.string().min(1).max(128).optional(),
  statVersion: z.string().min(1).max(128).optional(),
  metadataOnly: z.boolean().optional(),
  mediaUrl: desktopImageUrlSchema.optional(),
  dataUrl: z
    .string()
    .min(1)
    .max(Math.ceil((MAX_PROJECT_IMAGE_BYTES * 4) / 3) + 128)
    .optional(),
}

function isProjectImageBlobUrl(value: string): boolean {
  const match =
    /^blob:(https?):\/\/([a-zA-Z0-9.-]{1,253}|\[[a-fA-F0-9:.]{2,45}\])(?::(\d{1,5}))?\/[A-Za-z0-9-]{8,64}$/u.exec(
      value,
    )
  if (!match) return false
  const [, scheme, host, port] = match
  if (!host || (port !== undefined && Number(port) === 0)) return false
  if (scheme === 'http' && !['localhost', '127.0.0.1', '[::1]'].includes(host.toLowerCase())) {
    return false
  }
  if (
    !host.startsWith('[') &&
    host.split('.').some((label) => !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u.test(label))
  )
    return false
  // Validate IPv6, IPv4 and the port range after checking the raw authority.
  return URL.canParse(value.slice('blob:'.length))
}

// Only the Renderer projection can carry locally issued blob URLs and lease accounting.
const projectImageBaseShape = {
  ...projectImageTransportShape,
  mediaUrl: z
    .union([desktopImageUrlSchema, z.string().max(320).refine(isProjectImageBlobUrl)])
    .optional(),
  mediaLease: projectImageMediaLeaseSchema.optional(),
}

export const projectImageSchema = z
  .strictObject(projectImageBaseShape)
  .refine(
    (image) => Boolean(image.metadataOnly || image.mediaUrl || image.dataUrl),
    'Project image requires mediaUrl, dataUrl, or metadataOnly.',
  )
export type ProjectImage = z.infer<typeof projectImageSchema>

export const utilityProjectImageSchema = z
  .strictObject({
    ...projectImageTransportShape,
    streamGrantMeta: projectImageStreamGrantMetaSchema.optional(),
    remoteStreamId: z.string().uuid().optional(),
  })
  .refine(
    (image) =>
      Boolean(
        image.metadataOnly ||
        image.mediaUrl ||
        image.dataUrl ||
        image.streamGrantMeta ||
        image.remoteStreamId,
      ),
    'Utility project image requires mediaUrl, dataUrl, metadataOnly, streamGrantMeta, or remoteStreamId.',
  )
export type UtilityProjectImage = z.infer<typeof utilityProjectImageSchema>

export const remoteProjectImageWireSchema = z
  .strictObject({
    ...projectImageTransportShape,
    remoteStreamId: z.string().uuid().optional(),
  })
  .refine(
    (image) => Boolean(image.metadataOnly || image.dataUrl || image.remoteStreamId),
    'Remote project image response requires dataUrl, metadataOnly, or remoteStreamId.',
  )

export const localFileRevealInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  projectId: z.string().uuid().optional(),
  worktreeId: z.string().uuid().optional(),
})
export type LocalFileRevealInput = z.infer<typeof localFileRevealInputSchema>

export const localFileRevealResultSchema = z.strictObject({
  revealed: z.literal(true),
})
export type LocalFileRevealResult = z.infer<typeof localFileRevealResultSchema>

export const localHtmlBrowserOpenInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  projectId: z.string().uuid().optional(),
  worktreeId: z.string().uuid().optional(),
})
export type LocalHtmlBrowserOpenInput = z.infer<typeof localHtmlBrowserOpenInputSchema>

export const localHtmlBrowserOpenResultSchema = z.strictObject({
  opened: z.literal(true),
})
export type LocalHtmlBrowserOpenResult = z.infer<typeof localHtmlBrowserOpenResultSchema>

export const workspaceChangeFilePreviewSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('available'),
      changeSetId: z.string().uuid(),
      side: z.enum(['before', 'after', 'patch']),
      patchIndex: z.number().int().min(0).max(63).optional(),
      file: projectFileSchema,
      patchCount: z.number().int().min(0).max(64),
    }),
    z.strictObject({
      status: z.literal('unavailable'),
      changeSetId: z.string().uuid(),
      side: z.enum(['before', 'after', 'patch']),
      patchIndex: z.number().int().min(0).max(63).optional(),
      sessionId: z.string().uuid(),
      relativePath: z.string().min(1).max(4096),
      reason: z.enum([
        'not_recorded',
        'not_final',
        'blob_missing',
        'blob_corrupt',
        'too_large',
        'unsupported_encoding',
        'temporary_io',
      ]),
      patchCount: z.number().int().min(0).max(64),
    }),
  ])
  .refine(
    (preview) => jsonUtf8WithinBytes(preview, WORKSPACE_PREVIEW_BYTES),
    'Saved preview exceeds its serialized byte limit.',
  )
export type WorkspaceChangeFilePreview = z.infer<typeof workspaceChangeFilePreviewSchema>
