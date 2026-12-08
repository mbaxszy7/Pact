import { IMAGE_PREVIEW_PIXELS, IMAGE_PREVIEW_WORK_BYTES } from '@pact/contracts/images'

export type RasterImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface ParsedRasterImageHeader {
  mimeType: RasterImageMimeType
  width: number
  height: number
  bytesPerPixel: 4 | 8
}

const VALID_PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16])
const VALID_PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6])

function parsePng(bytes: Buffer): ParsedRasterImageHeader | undefined {
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return undefined
  }
  let width = 0
  let height = 0
  let bitDepth = 8
  let hasIdat = false
  let hasIend = false
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const chunkLen = bytes.readUInt32BE(offset)
    const chunkType = bytes.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const nextOffset = dataStart + chunkLen + 4
    if (nextOffset > bytes.length) return undefined
    if (offset === 8) {
      if (chunkType !== 'IHDR' || chunkLen !== 13) return undefined
      width = bytes.readUInt32BE(dataStart)
      height = bytes.readUInt32BE(dataStart + 4)
      bitDepth = bytes[dataStart + 8] ?? 0
      const colorType = bytes[dataStart + 9] ?? 255
      if (
        width <= 0 ||
        height <= 0 ||
        !VALID_PNG_BIT_DEPTHS.has(bitDepth) ||
        !VALID_PNG_COLOR_TYPES.has(colorType)
      ) {
        return undefined
      }
    } else if (chunkType === 'IDAT') {
      hasIdat = true
    } else if (chunkType === 'IEND') {
      hasIend = true
      break
    }
    offset = nextOffset
  }
  if (!width || !height || !hasIdat || !hasIend) return undefined
  return { mimeType: 'image/png', width, height, bytesPerPixel: bitDepth === 16 ? 8 : 4 }
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  )
}

function skipJpegEntropyScan(bytes: Buffer, start: number): number {
  let offset = start
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    let next = offset + 1
    while (next < bytes.length && bytes[next] === 0xff) next += 1
    if (next >= bytes.length) return bytes.length
    const code = bytes[next]!
    if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
      offset = next + 1
      continue
    }
    return offset
  }
  return bytes.length
}

function parseJpeg(bytes: Buffer): ParsedRasterImageHeader | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let width = 0
  let height = 0
  let hasSos = false
  let hasEoi = false
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) return undefined
    const marker = bytes[offset]!
    offset += 1
    if (marker === 0x00) return undefined
    if (marker === 0xd9) {
      hasEoi = true
      break
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (offset + 2 > bytes.length) return undefined
    const segLen = bytes.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > bytes.length) return undefined
    if (isJpegSofMarker(marker)) {
      if (segLen < 7) return undefined
      height = bytes.readUInt16BE(offset + 3)
      width = bytes.readUInt16BE(offset + 5)
    }
    if (marker === 0xda) {
      hasSos = true
      offset = skipJpegEntropyScan(bytes, offset + segLen)
      continue
    }
    offset += segLen
  }
  if (!width || !height || !hasSos || !hasEoi) return undefined
  return { mimeType: 'image/jpeg', width, height, bytesPerPixel: 4 }
}

function skipGifSubBlocks(bytes: Buffer, start: number): number | undefined {
  let offset = start
  while (offset < bytes.length) {
    const size = bytes[offset]!
    offset += 1
    if (size === 0) return offset
    if (offset + size > bytes.length) return undefined
    offset += size
  }
  return undefined
}

function parseGif(bytes: Buffer): ParsedRasterImageHeader | undefined {
  if (bytes.length < 14) return undefined
  const header = bytes.subarray(0, 6).toString('ascii')
  if (header !== 'GIF87a' && header !== 'GIF89a') return undefined
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  if (!width || !height) return undefined
  const packed = bytes[10]!
  let offset = 13
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1))
  }
  if (offset >= bytes.length) return undefined
  let hasFrame = false
  let hasTrailer = false
  while (offset < bytes.length) {
    const introducer = bytes[offset]!
    offset += 1
    if (introducer === 0x3b) {
      hasTrailer = true
      break
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) return undefined
      offset += 1 // extension label
      const next = skipGifSubBlocks(bytes, offset)
      if (next === undefined) return undefined
      offset = next
      continue
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) return undefined
      const imgPacked = bytes[offset + 8]!
      offset += 9
      if ((imgPacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1))
      }
      if (offset >= bytes.length) return undefined
      offset += 1 // LZW minimum code size
      const next = skipGifSubBlocks(bytes, offset)
      if (next === undefined) return undefined
      offset = next
      hasFrame = true
      continue
    }
    return undefined
  }
  if (!hasFrame || !hasTrailer) return undefined
  return { mimeType: 'image/gif', width, height, bytesPerPixel: 4 }
}

function parseWebp(bytes: Buffer): ParsedRasterImageHeader | undefined {
  if (
    bytes.length < 20 ||
    bytes.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return undefined
  }
  const riffSize = bytes.readUInt32LE(4)
  if (riffSize < 12 || 8 + riffSize > bytes.length) return undefined
  const riffEnd = 8 + riffSize
  let width = 0
  let height = 0
  let hasImageChunk = false
  let offset = 12
  while (offset + 8 <= riffEnd) {
    const fourCC = bytes.subarray(offset, offset + 4).toString('ascii')
    const chunkSize = bytes.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    if (dataStart + chunkSize > riffEnd) return undefined
    if (fourCC === 'VP8 ') {
      if (
        chunkSize < 10 ||
        (bytes[dataStart]! & 0x01) !== 0 ||
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        return undefined
      }
      width = bytes.readUInt16LE(dataStart + 6) & 0x3fff
      height = bytes.readUInt16LE(dataStart + 8) & 0x3fff
      hasImageChunk = true
    } else if (fourCC === 'VP8L') {
      if (chunkSize < 5 || bytes[dataStart] !== 0x2f) return undefined
      const bits = bytes.readUInt32LE(dataStart + 1)
      width = (bits & 0x3fff) + 1
      height = ((bits >>> 14) & 0x3fff) + 1
      hasImageChunk = true
    } else if (fourCC === 'VP8X') {
      if (chunkSize < 10) return undefined
      width =
        1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16))
      height =
        1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16))
    } else if (fourCC === 'ANMF') {
      if (chunkSize < 16) return undefined
      hasImageChunk = true
    }
    offset = dataStart + chunkSize + (chunkSize & 1)
  }
  if (!width || !height || !hasImageChunk) return undefined
  return { mimeType: 'image/webp', width, height, bytesPerPixel: 4 }
}

/** Parses raster image format, structural integrity, and pixel dimensions from bounded bytes. */
export function parseRasterImageHeader(bytes: Buffer): ParsedRasterImageHeader | undefined {
  return parsePng(bytes) ?? parseJpeg(bytes) ?? parseGif(bytes) ?? parseWebp(bytes)
}

/** Enforces the same pixel and decode working-memory admission budgets as conversation image previews. */
export function withinRasterDecodeBudget(
  byteLength: number,
  header: Pick<ParsedRasterImageHeader, 'width' | 'height' | 'bytesPerPixel'>,
): boolean {
  const pixels = header.width * header.height
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > IMAGE_PREVIEW_PIXELS) return false
  const workBytes = byteLength * 2 + pixels * header.bytesPerPixel
  return Number.isSafeInteger(workBytes) && workBytes <= IMAGE_PREVIEW_WORK_BYTES
}
