import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readlink, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

import {
  directoryFileOperationInputSchema,
  directoryFileOperationResultSchema,
  MAX_DIRECTORY_DEPTH,
  PROJECT_FILE_PREVIEW_BYTES,
  PROJECT_IMAGE_PREVIEW_BYTES,
  type DirectoryFileOperationInput,
  type DirectoryFileOperationResult,
} from '@pact/contracts/directory-file-operations'

import {
  parseRasterImageHeader,
  withinRasterDecodeBudget,
  type RasterImageMimeType,
} from '../project-file/raster-image-header.js'

const MAX_SYMLINK_HOPS = 16
const IMAGE_READ_CHUNK_BYTES = 64 * 1024
const IMAGE_EXTENSION_MIME: Readonly<Record<string, RasterImageMimeType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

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

function isContainedRelativePath(rel: string): boolean {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function normalizeSymlinkTarget(rawTarget: string): string | undefined {
  if (!rawTarget || rawTarget.includes('\0')) return undefined
  if (/^(?:\\\\\?|\\\?\?)\\[a-z]:[\\/]/iu.test(rawTarget)) {
    return rawTarget.slice(4)
  }
  if (/^(?:\\\\|\/\/|\\\?\?\\)/u.test(rawTarget)) {
    return undefined
  }
  return rawTarget
}

async function verifyRootIdentity(input: DirectoryFileOperationInput): Promise<void> {
  const root = await stat('.', { bigint: true })
  if (
    !root.isDirectory() ||
    root.dev.toString() !== input.rootDevice ||
    root.ino.toString() !== input.rootInode
  )
    throw new DirectoryFileError('PATH_CHANGED', 'The Project directory identity changed.')
}

async function verifyRootDirectory(input: DirectoryFileOperationInput): Promise<void> {
  for (const value of [...input.directories, input.name])
    if (value.includes(sep))
      throw new DirectoryFileError('UNSUPPORTED', 'Invalid preview file-name component.')
  await verifyRootIdentity(input)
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

/**
 * Walks from the verified workspace root component-by-component, rejecting remote/UNC or
 * root-escaping symlinks via `readlink()` before any target access, resolving `..` dynamically
 * against the actually traversed directory stack, and verifying every entered directory `(dev, ino)`
 * against TOCTOU swaps.
 */
async function enterContainedImagePath(
  input: DirectoryFileOperationInput,
): Promise<{ leafName: string; named: BigIntStats; relativePath: string }> {
  await verifyRootDirectory(input)
  const rootReal = process.cwd()
  const stack: Array<{ name: string; dev: bigint; ino: bigint }> = []
  const pending: string[] = [...input.directories, input.name]
  let hops = 0

  while (pending.length > 0) {
    if (Date.now() >= input.deadlineAt)
      throw new DirectoryFileError('CANCELLED', 'Image preview timed out.')
    const component = pending.shift()!
    if (component === '..') {
      // Only reachable via validated symlink targets; step back strictly inside the verified stack.
      if (stack.length === 0)
        throw new DirectoryFileError(
          'UNSUPPORTED',
          'Inline image previews must stay inside this workspace.',
        )
      stack.pop()
      process.chdir('..')
      // oxlint-disable-next-line no-await-in-loop -- Verify parent directory identity after stepping up.
      const parent = await stat('.', { bigint: true })
      const expected = stack.at(-1)
      const matchesExpected = expected
        ? parent.dev === expected.dev && parent.ino === expected.ino
        : parent.dev.toString() === input.rootDevice && parent.ino.toString() === input.rootInode
      if (!parent.isDirectory() || !matchesExpected)
        throw new DirectoryFileError(
          'PATH_CHANGED',
          'A Project directory changed during navigation.',
        )
      continue
    }
    if (
      !component ||
      component === '.' ||
      component.includes('/') ||
      component.includes('\\') ||
      component.includes('\0')
    ) {
      throw new DirectoryFileError('UNSUPPORTED', 'Invalid image path component.')
    }
    // oxlint-disable-next-line no-await-in-loop -- Each component is checked against the anchored cwd before stepping.
    const named = await lstat(`./${component}`, { bigint: true })
    if (named.isSymbolicLink()) {
      hops += 1
      if (hops > MAX_SYMLINK_HOPS)
        throw new DirectoryFileError('UNSUPPORTED', 'Too many symbolic links.')
      // oxlint-disable-next-line no-await-in-loop -- Inspect symlink target without following or touching remote targets.
      const rawTarget = await readlink(`./${component}`)
      const cleanedTarget = normalizeSymlinkTarget(rawTarget)
      if (!cleanedTarget)
        throw new DirectoryFileError(
          'UNSUPPORTED',
          'Inline image previews must stay inside this workspace.',
        )
      let nextSegments: string[]
      if (isAbsolute(cleanedTarget)) {
        const rel = relative(rootReal, resolve(cleanedTarget))
        if (!isContainedRelativePath(rel))
          throw new DirectoryFileError(
            'UNSUPPORTED',
            'Inline image previews must stay inside this workspace.',
          )
        nextSegments = rel.split(/[\\/]/u).filter(Boolean)
        process.chdir(rootReal)
        // oxlint-disable-next-line no-await-in-loop -- Re-verify anchored workspace root identity after resetting cwd.
        await verifyRootIdentity(input)
        stack.length = 0
      } else {
        // Preserve `..` segments in symlink targets so they execute against the real traversed
        // directory stack instead of collapsing lexically across unvisited symlinked directories.
        nextSegments = cleanedTarget.split(/[\\/]/u).filter((seg) => seg.length > 0 && seg !== '.')
      }
      if (
        nextSegments.length === 0 ||
        stack.length + nextSegments.length + pending.length > MAX_DIRECTORY_DEPTH + 1
      )
        throw new DirectoryFileError(
          'UNSUPPORTED',
          'Inline image previews must stay inside this workspace.',
        )
      pending.unshift(...nextSegments)
      continue
    }

    if (pending.length > 0) {
      if (!named.isDirectory())
        throw new DirectoryFileError(
          'UNSUPPORTED',
          'Non-directory ancestors cannot be traversed for image previews.',
        )
      process.chdir(`./${component}`)
      // oxlint-disable-next-line no-await-in-loop -- Verify the entered directory matches the checked lstat identity.
      const entered = await stat('.', { bigint: true })
      if (!sameObject(named, entered) || !entered.isDirectory())
        throw new DirectoryFileError(
          'PATH_CHANGED',
          'A Project directory changed during navigation.',
        )
      stack.push({ name: component, dev: entered.dev, ino: entered.ino })
      continue
    }

    return {
      leafName: component,
      named,
      relativePath: [...stack.map((item) => item.name), component].join('/'),
    }
  }

  throw new DirectoryFileError('UNSUPPORTED', 'This path does not point to an image file.')
}

async function readImagePreview(
  input: DirectoryFileOperationInput,
): Promise<DirectoryFileOperationResult> {
  const { leafName, named, relativePath } = await enterContainedImagePath(input)
  if (Date.now() >= input.deadlineAt)
    throw new DirectoryFileError('CANCELLED', 'Image preview timed out.')
  const expectedMime = IMAGE_EXTENSION_MIME[extname(leafName).toLowerCase()]
  if (!expectedMime) throw new DirectoryFileError('UNSUPPORTED', 'Unsupported inline image format.')
  if (!named.isFile() || named.isSymbolicLink())
    throw new DirectoryFileError('UNSUPPORTED', 'This path is not a regular image file.')

  const leaf = `./${leafName}`
  const handle = await open(
    leaf,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
  )
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || !sameObject(named, before))
      throw new DirectoryFileError(
        'PATH_CHANGED',
        'This image changed while being read. Try again.',
      )
    if (before.size <= 0n) throw new DirectoryFileError('UNSUPPORTED', 'This image file is empty.')
    if (before.size > BigInt(PROJECT_IMAGE_PREVIEW_BYTES))
      throw new DirectoryFileError('TOO_LARGE', 'Image exceeds the 4 MiB preview limit.')

    const targetBytes = Number(before.size)
    const buffer = Buffer.allocUnsafe(targetBytes + 1)
    let length = 0
    while (length < buffer.length) {
      if (Date.now() >= input.deadlineAt)
        throw new DirectoryFileError('CANCELLED', 'Image preview timed out.')
      const toRead = Math.min(IMAGE_READ_CHUNK_BYTES, buffer.length - length)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded sequential descriptor read up to size + 1.
      const { bytesRead } = await handle.read(buffer, length, toRead, length)
      if (!bytesRead) break
      length += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    const stillNamed = await lstat(leaf, { bigint: true })
    if (
      length !== targetBytes ||
      length <= 0 ||
      length > PROJECT_IMAGE_PREVIEW_BYTES ||
      !stableVersion(before, after) ||
      !stableVersion(after, stillNamed) ||
      stillNamed.isSymbolicLink()
    ) {
      throw new DirectoryFileError(
        'PATH_CHANGED',
        'This image changed while being read. Try again.',
      )
    }
    const bytes = buffer.subarray(0, length)
    const header = parseRasterImageHeader(bytes)
    if (!header || header.mimeType !== expectedMime) {
      throw new DirectoryFileError(
        'UNSUPPORTED',
        'File contents do not match a valid supported image.',
      )
    }
    if (!withinRasterDecodeBudget(length, header)) {
      throw new DirectoryFileError(
        'TOO_LARGE',
        'Image dimensions exceed the preview decoding budget.',
      )
    }
    if (Date.now() >= input.deadlineAt)
      throw new DirectoryFileError('CANCELLED', 'Image preview timed out.')

    return {
      ok: true,
      existed: true,
      hash: createHash('sha256').update(bytes).digest('hex'),
      bytes: length,
      mode: Number(after.mode & 0o7777n),
      device: after.dev.toString(),
      inode: after.ino.toString(),
      imagePreview: {
        relativePath,
        mimeType: header.mimeType,
        width: header.width,
        height: header.height,
        dataBase64: bytes.toString('base64'),
      },
    }
  } finally {
    await handle.close()
  }
}

async function execute(input: DirectoryFileOperationInput): Promise<DirectoryFileOperationResult> {
  if (Date.now() >= input.deadlineAt)
    throw new DirectoryFileError('CANCELLED', 'File preview timed out.')
  if (input.operation === 'imagePreview') {
    return readImagePreview(input)
  }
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
