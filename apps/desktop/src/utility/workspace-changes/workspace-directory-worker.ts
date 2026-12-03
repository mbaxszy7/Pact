import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import { sep } from 'node:path'

import {
  directoryFileOperationInputSchema,
  directoryFileOperationResultSchema,
  PROJECT_FILE_PREVIEW_BYTES,
  type DirectoryFileOperationInput,
  type DirectoryFileOperationResult,
} from '@pact/contracts/directory-file-operations'

type FailureCode = Extract<DirectoryFileOperationResult, { ok: false }>['code']
class DirectoryFileError extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
  ) {
    super(message)
  }
}

function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function stableVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameObject(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && Reflect.get(error, 'code') === 'ENOENT'
}

async function verifyRootDirectory(input: DirectoryFileOperationInput): Promise<void> {
  for (const value of [...input.directories, input.name])
    if (value.includes(sep))
      throw new DirectoryFileError('UNSUPPORTED', 'Invalid preview file-name component.')
  const root = await stat('.', { bigint: true })
  if (
    !root.isDirectory() ||
    root.dev.toString() !== input.rootDevice ||
    root.ino.toString() !== input.rootInode
  )
    throw new DirectoryFileError('PATH_CHANGED', 'The Project directory identity changed.')
}

/** Read-only preview traversal uses this process's anchored cwd, never a reconstructed absolute path. */
async function enterDirectory(input: DirectoryFileOperationInput): Promise<void> {
  await verifyRootDirectory(input)
  for (const component of input.directories) {
    // oxlint-disable-next-line no-await-in-loop -- Each checked directory becomes the cwd anchor for the next component.
    const named = await lstat(`./${component}`, { bigint: true })
    if (named.isSymbolicLink() || !named.isDirectory())
      throw new DirectoryFileError(
        'UNSUPPORTED',
        'Linked or non-directory ancestors cannot be previewed.',
      )
    process.chdir(`./${component}`)
    // oxlint-disable-next-line no-await-in-loop -- Verify the cwd object before accessing its next child.
    const entered = await stat('.', { bigint: true })
    if (!sameObject(named, entered) || !entered.isDirectory())
      throw new DirectoryFileError('PATH_CHANGED', 'A Project directory changed during navigation.')
  }
}

async function readPreview(
  leaf: string,
  deadlineAt: number,
): Promise<DirectoryFileOperationResult> {
  if (Date.now() >= deadlineAt) throw new DirectoryFileError('CANCELLED', 'File preview timed out.')
  const named = await lstat(leaf, { bigint: true })
  if (!named.isFile() || named.isSymbolicLink())
    throw new DirectoryFileError('UNSUPPORTED', 'This link does not point to a file.')
  const handle = await open(
    leaf,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  )
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || !sameObject(named, before))
      throw new DirectoryFileError('PATH_CHANGED', 'This file changed while being read. Try again.')
    if (before.size > BigInt(PROJECT_FILE_PREVIEW_BYTES))
      throw new DirectoryFileError('TOO_LARGE', 'This file is too large to preview.')
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let length = 0
    while (length < buffer.length) {
      if (Date.now() >= deadlineAt)
        throw new DirectoryFileError('CANCELLED', 'File preview timed out.')
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read the same bounded descriptor sequentially until EOF or the byte limit.
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    const stillNamed = await lstat(leaf, { bigint: true })
    if (
      length !== Number(before.size) ||
      !stableVersion(before, after) ||
      !stableVersion(after, stillNamed) ||
      stillNamed.isSymbolicLink()
    )
      throw new DirectoryFileError('PATH_CHANGED', 'This file changed while being read. Try again.')
    const bytes = buffer.subarray(0, length)
    if (bytes.includes(0))
      throw new DirectoryFileError('UNSUPPORTED', 'Binary files cannot be previewed.')
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new DirectoryFileError('UNSUPPORTED', 'This file is not valid UTF-8 text.')
    }
    const preview: DirectoryFileOperationResult = {
      ok: true,
      existed: true,
      hash: createHash('sha256').update(bytes).digest('hex'),
      bytes: Number(after.size),
      mode: Number(after.mode & 0o7777n),
      device: after.dev.toString(),
      inode: after.ino.toString(),
      preview: { content, updatedAt: new Date(Number(after.mtimeMs)).toISOString() },
    }
    if (Buffer.byteLength(JSON.stringify(preview), 'utf8') > PROJECT_FILE_PREVIEW_BYTES)
      throw new DirectoryFileError('TOO_LARGE', 'This file is too large to preview.')
    if (Date.now() >= deadlineAt)
      throw new DirectoryFileError('CANCELLED', 'File preview timed out.')
    return preview
  } finally {
    await handle.close()
  }
}

async function execute(input: DirectoryFileOperationInput): Promise<DirectoryFileOperationResult> {
  if (Date.now() >= input.deadlineAt)
    throw new DirectoryFileError('CANCELLED', 'File preview timed out.')
  await enterDirectory(input)
  return readPreview(`./${input.name}`, input.deadlineAt)
}

const parentPort = process.parentPort
if (!parentPort) throw new Error('A directory operation requires an Electron parent port.')
let started = false
const receive = (event: Electron.MessageEvent): void => {
  if (started) return
  started = true
  parentPort.removeListener('message', receive)
  void (async () => {
    let result: DirectoryFileOperationResult
    try {
      result = await execute(directoryFileOperationInputSchema.parse(event.data))
    } catch (error) {
      result =
        error instanceof DirectoryFileError
          ? { ok: false, code: error.code, message: error.message }
          : {
              ok: false,
              code: isMissing(error) ? 'PATH_CHANGED' : 'IO',
              message: 'The file preview could not finish safely.',
            }
    }
    parentPort.postMessage(directoryFileOperationResultSchema.parse(result))
    setImmediate(() => process.exit(0))
  })().catch(() => {
    process.exitCode = 1
  })
}
parentPort.on('message', receive)
