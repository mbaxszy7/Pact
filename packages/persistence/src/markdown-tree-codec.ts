import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import {
  collaborationMarkdownNodeSchema,
  collaborationMarkdownTreeWithinBudget,
  type CollaborationMarkdownNode,
} from '@pact/contracts'

import { RunOperationConflictError } from './conversation-repository/types.js'

const limit = 40 * 1024
function bounded(bytes: Buffer): Buffer {
  if (!bytes.length || bytes.length > limit)
    throw new RunOperationConflictError('Markdown page exceeds its byte budget.')
  return bytes
}

function validate(value: unknown): CollaborationMarkdownNode {
  const tree = collaborationMarkdownNodeSchema.parse(value)
  if (!collaborationMarkdownTreeWithinBudget(tree))
    throw new RunOperationConflictError('Invalid Markdown projection page.')
  return tree
}

export function encodeMarkdownTree(tree: CollaborationMarkdownNode): Buffer {
  const json = bounded(Buffer.from(JSON.stringify(validate(tree))))
  return bounded(
    zstdCompressSync(json, {
      params: {
        [constants.ZSTD_c_compressionLevel]: 3,
        [constants.ZSTD_c_checksumFlag]: 1,
        [constants.ZSTD_c_windowLog]: 16,
      },
    }),
  )
}

export function decodeMarkdownTree(blob: Buffer): CollaborationMarkdownNode {
  bounded(blob)
  if (blob.length < 5 || blob.readUInt32LE(0) !== 0xfd2fb528 || !(blob[4]! & 4))
    throw new RunOperationConflictError('Invalid zstd Markdown projection frame.')
  const json = bounded(
    zstdDecompressSync(blob, {
      maxOutputLength: limit,
      params: { [constants.ZSTD_d_windowLogMax]: 16 },
    }),
  )
  return validate(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)))
}
