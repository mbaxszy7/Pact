import type { FileHandle } from 'node:fs/promises'

import type { ProjectImageMimeType } from '@pact/contracts'

import { IMAGE_PREVIEW_PIXELS, IMAGE_PREVIEW_WORK_BYTES } from '@pact/contracts/images'

export type RasterImageMimeType = ProjectImageMimeType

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
    } else if (chunkType === 'IHDR') {
      return undefined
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
    const code = bytes.readUInt8(next)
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
    const marker = bytes.readUInt8(offset)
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
      const sofHeight = bytes.readUInt16BE(offset + 3)
      const sofWidth = bytes.readUInt16BE(offset + 5)
      if (!sofWidth || !sofHeight) return undefined
      if (width !== 0 && (sofWidth !== width || sofHeight !== height)) return undefined
      width = sofWidth
      height = sofHeight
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
    const size = bytes.readUInt8(offset)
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
  const packed = bytes.readUInt8(10)
  let offset = 13
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1))
  }
  if (offset >= bytes.length) return undefined
  let hasFrame = false
  let hasTrailer = false
  while (offset < bytes.length) {
    const introducer = bytes.readUInt8(offset)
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
      const left = bytes.readUInt16LE(offset)
      const top = bytes.readUInt16LE(offset + 2)
      const frameW = bytes.readUInt16LE(offset + 4)
      const frameH = bytes.readUInt16LE(offset + 6)
      if (!frameW || !frameH || left + frameW > width || top + frameH > height) return undefined
      const imgPacked = bytes.readUInt8(offset + 8)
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

function readUInt24LE(bytes: Buffer, offset: number): number {
  return (
    bytes.readUInt8(offset) |
    (bytes.readUInt8(offset + 1) << 8) |
    (bytes.readUInt8(offset + 2) << 16)
  )
}

function parseVp8Bitstream(
  bytes: Buffer,
  dataStart: number,
  chunkSize: number,
): { width: number; height: number } | undefined {
  if (
    chunkSize < 10 ||
    (bytes.readUInt8(dataStart) & 0x01) !== 0 ||
    bytes[dataStart + 3] !== 0x9d ||
    bytes[dataStart + 4] !== 0x01 ||
    bytes[dataStart + 5] !== 0x2a
  ) {
    return undefined
  }
  const width = bytes.readUInt16LE(dataStart + 6) & 0x3fff
  const height = bytes.readUInt16LE(dataStart + 8) & 0x3fff
  return width > 0 && height > 0 ? { width, height } : undefined
}

function parseVp8lBitstream(
  bytes: Buffer,
  dataStart: number,
  chunkSize: number,
): { width: number; height: number } | undefined {
  if (chunkSize < 5 || bytes[dataStart] !== 0x2f) return undefined
  const bits = bytes.readUInt32LE(dataStart + 1)
  const width = (bits & 0x3fff) + 1
  const height = ((bits >>> 14) & 0x3fff) + 1
  return width > 0 && height > 0 ? { width, height } : undefined
}

function parseAnmfChunk(
  bytes: Buffer,
  dataStart: number,
  chunkSize: number,
  canvasWidth: number,
  canvasHeight: number,
): boolean {
  if (chunkSize < 16) return false
  const frameX = readUInt24LE(bytes, dataStart) * 2
  const frameY = readUInt24LE(bytes, dataStart + 3) * 2
  const frameW = readUInt24LE(bytes, dataStart + 6) + 1
  const frameH = readUInt24LE(bytes, dataStart + 9) + 1
  if (frameX + frameW > canvasWidth || frameY + frameH > canvasHeight) return false

  const frameEnd = dataStart + chunkSize
  let subOffset = dataStart + 16
  let hasFrameBitstream = false
  while (subOffset + 8 <= frameEnd) {
    const subFourCC = bytes.subarray(subOffset, subOffset + 4).toString('ascii')
    const subSize = bytes.readUInt32LE(subOffset + 4)
    const subData = subOffset + 8
    if (subData + subSize > frameEnd) return false
    if (subFourCC === 'VP8 ' || subFourCC === 'VP8L') {
      if (hasFrameBitstream) return false
      const dims =
        subFourCC === 'VP8 '
          ? parseVp8Bitstream(bytes, subData, subSize)
          : parseVp8lBitstream(bytes, subData, subSize)
      if (!dims || dims.width !== frameW || dims.height !== frameH) return false
      hasFrameBitstream = true
    } else if (subFourCC === 'VP8X' || subFourCC === 'ANMF') {
      return false
    }
    subOffset = subData + subSize + (subSize & 1)
  }
  return hasFrameBitstream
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

  const firstFourCC = bytes.subarray(12, 16).toString('ascii')
  const firstSize = bytes.readUInt32LE(16)
  const firstData = 20
  if (firstData + firstSize > riffEnd) return undefined
  let offset = firstData + firstSize + (firstSize & 1)

  // Simple WebP: single VP8/VP8L chunk at offset 12, rejecting duplicate/conflicting primary chunks.
  if (firstFourCC === 'VP8 ' || firstFourCC === 'VP8L') {
    const dims =
      firstFourCC === 'VP8 '
        ? parseVp8Bitstream(bytes, firstData, firstSize)
        : parseVp8lBitstream(bytes, firstData, firstSize)
    if (!dims) return undefined
    while (offset + 8 <= riffEnd) {
      const fourCC = bytes.subarray(offset, offset + 4).toString('ascii')
      const chunkSize = bytes.readUInt32LE(offset + 4)
      const dataStart = offset + 8
      if (dataStart + chunkSize > riffEnd) return undefined
      if (fourCC === 'VP8 ' || fourCC === 'VP8L' || fourCC === 'VP8X' || fourCC === 'ANMF') {
        return undefined
      }
      offset = dataStart + chunkSize + (chunkSize & 1)
    }
    return { mimeType: 'image/webp', width: dims.width, height: dims.height, bytesPerPixel: 4 }
  }

  // Extended WebP: VP8X must come first and establish authoritative canvas dimensions.
  if (firstFourCC !== 'VP8X' || firstSize !== 10) return undefined
  const flags = bytes.readUInt8(firstData)
  const isAnimated = (flags & 0x02) !== 0
  const canvasW = readUInt24LE(bytes, firstData + 4) + 1
  const canvasH = readUInt24LE(bytes, firstData + 7) + 1
  if (!canvasW || !canvasH) return undefined

  let hasStaticImage = false
  let frameCount = 0
  while (offset + 8 <= riffEnd) {
    const fourCC = bytes.subarray(offset, offset + 4).toString('ascii')
    const chunkSize = bytes.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    if (dataStart + chunkSize > riffEnd) return undefined
    if (fourCC === 'VP8X') return undefined
    if (isAnimated) {
      if (fourCC === 'VP8 ' || fourCC === 'VP8L') return undefined
      if (fourCC === 'ANMF') {
        if (!parseAnmfChunk(bytes, dataStart, chunkSize, canvasW, canvasH)) return undefined
        frameCount += 1
      }
    } else {
      if (fourCC === 'ANMF') return undefined
      if (fourCC === 'VP8 ' || fourCC === 'VP8L') {
        if (hasStaticImage) return undefined
        const dims =
          fourCC === 'VP8 '
            ? parseVp8Bitstream(bytes, dataStart, chunkSize)
            : parseVp8lBitstream(bytes, dataStart, chunkSize)
        if (!dims || dims.width !== canvasW || dims.height !== canvasH) return undefined
        hasStaticImage = true
      }
    }
    offset = dataStart + chunkSize + (chunkSize & 1)
  }
  if (isAnimated ? frameCount === 0 : !hasStaticImage) return undefined
  return { mimeType: 'image/webp', width: canvasW, height: canvasH, bytesPerPixel: 4 }
}

function parseBmp(bytes: Buffer, totalByteLength: number): ParsedRasterImageHeader | undefined {
  if (bytes.length < 26 || totalByteLength < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    return undefined
  }
  const declaredFileSize = bytes.readUInt32LE(2)
  const pixelOffset = bytes.readUInt32LE(10)
  const dibSize = bytes.readUInt32LE(14)
  if (
    declaredFileSize < 26 ||
    declaredFileSize > totalByteLength ||
    pixelOffset < 14 + dibSize ||
    pixelOffset >= totalByteLength
  ) {
    return undefined
  }
  let width = 0
  let height = 0
  let planes = 0
  let bpp = 0
  if (dibSize === 12) {
    width = bytes.readUInt16LE(18)
    height = bytes.readUInt16LE(20)
    planes = bytes.readUInt16LE(22)
    bpp = bytes.readUInt16LE(24)
  } else if (dibSize >= 40 && 14 + dibSize <= bytes.length) {
    width = bytes.readInt32LE(18)
    const rawHeight = bytes.readInt32LE(22)
    height = rawHeight === -2147483648 ? 0 : Math.abs(rawHeight)
    planes = bytes.readUInt16LE(26)
    bpp = bytes.readUInt16LE(28)
  } else {
    return undefined
  }
  if (width <= 0 || height <= 0 || planes !== 1 || ![1, 4, 8, 16, 24, 32].includes(bpp)) {
    return undefined
  }
  return { mimeType: 'image/bmp', width, height, bytesPerPixel: 4 }
}

function parseIco(bytes: Buffer, totalByteLength: number): ParsedRasterImageHeader | undefined {
  if (bytes.length < 22 || totalByteLength < 22) return undefined
  if (bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return undefined
  const count = bytes.readUInt16LE(4)
  if (count < 1 || count > 256) return undefined
  const dirEnd = 6 + count * 16
  if (dirEnd > bytes.length || dirEnd > totalByteLength) return undefined
  let bestWidth = 0
  let bestHeight = 0
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16
    let w = bytes.readUInt8(off) || 256
    let h = bytes.readUInt8(off + 1) || 256
    const entrySize = bytes.readUInt32LE(off + 8)
    const entryOffset = bytes.readUInt32LE(off + 12)
    if (entrySize <= 0 || entryOffset < dirEnd || entryOffset + entrySize > totalByteLength) {
      return undefined
    }
    if (
      entryOffset + 24 <= bytes.length &&
      bytes[entryOffset] === 0x89 &&
      bytes[entryOffset + 1] === 0x50 &&
      bytes[entryOffset + 2] === 0x4e &&
      bytes[entryOffset + 3] === 0x47
    ) {
      const pngW = bytes.readUInt32BE(entryOffset + 16)
      const pngH = bytes.readUInt32BE(entryOffset + 20)
      if (pngW > 0 && pngH > 0) {
        w = pngW
        h = pngH
      }
    }
    if (w * h > bestWidth * bestHeight) {
      bestWidth = w
      bestHeight = h
    }
  }
  if (!bestWidth || !bestHeight) return undefined
  return { mimeType: 'image/x-icon', width: bestWidth, height: bestHeight, bytesPerPixel: 4 }
}

interface IsoBoxHeader {
  readonly type: string
  readonly dataStart: number
  readonly end: number
}

function readIsoBoxHeader(
  bytes: Buffer,
  offset: number,
  limit: number,
  totalLimit: number,
): IsoBoxHeader | undefined {
  if (offset + 8 > limit) return undefined
  const size32 = bytes.readUInt32BE(offset)
  const type = bytes.subarray(offset + 4, offset + 8).toString('ascii')
  let dataStart = offset + 8
  let boxSize = size32
  if (size32 === 1) {
    if (offset + 16 > limit) return undefined
    const size64 = bytes.readBigUInt64BE(offset + 8)
    if (size64 < 16n || size64 > BigInt(totalLimit)) return undefined
    boxSize = Number(size64)
    dataStart = offset + 16
  } else if (size32 === 0) {
    boxSize = totalLimit - offset
  } else if (size32 < 8) {
    return undefined
  }
  const end = offset + boxSize
  if (end <= dataStart - 1 || end > totalLimit) return undefined
  return { type, dataStart, end }
}

interface AvifMetaInfo {
  primaryItemId?: number | undefined
  readonly ispeByPropertyIndex: Map<number, { width: number; height: number }>
  readonly itemProperties: Map<number, number[]>
  readonly allIspe: Array<{ width: number; height: number }>
  invalid: boolean
}

function parseAvifPitm(bytes: Buffer, box: IsoBoxHeader, info: AvifMetaInfo): void {
  if (box.end > bytes.length || box.end - box.dataStart < 6) {
    info.invalid = true
    return
  }
  const version = bytes.readUInt8(box.dataStart)
  if (version === 0) {
    info.primaryItemId = bytes.readUInt16BE(box.dataStart + 4)
  } else if (version === 1) {
    if (box.end - box.dataStart < 8) {
      info.invalid = true
      return
    }
    info.primaryItemId = bytes.readUInt32BE(box.dataStart + 4)
  }
}

function parseAvifIpco(
  bytes: Buffer,
  box: IsoBoxHeader,
  totalLimit: number,
  budget: { boxes: number },
  info: AvifMetaInfo,
): void {
  const scanEnd = Math.min(box.end, bytes.length)
  let offset = box.dataStart
  let propIndex = 0
  while (offset + 8 <= scanEnd) {
    budget.boxes += 1
    if (budget.boxes > 256) {
      info.invalid = true
      return
    }
    const prop = readIsoBoxHeader(bytes, offset, scanEnd, totalLimit)
    if (!prop || prop.end > bytes.length) {
      info.invalid = true
      return
    }
    propIndex += 1
    if (prop.type === 'ispe') {
      if (prop.dataStart + 12 <= bytes.length && prop.end >= prop.dataStart + 12) {
        const width = bytes.readUInt32BE(prop.dataStart + 4)
        const height = bytes.readUInt32BE(prop.dataStart + 8)
        if (width > 0 && height > 0) {
          const dims = { width, height }
          info.ispeByPropertyIndex.set(propIndex, dims)
          info.allIspe.push(dims)
        }
      }
    }
    offset = prop.end
  }
}

function parseAvifIpma(bytes: Buffer, box: IsoBoxHeader, info: AvifMetaInfo): void {
  if (box.end > bytes.length || box.end - box.dataStart < 8) {
    info.invalid = true
    return
  }
  const version = bytes.readUInt8(box.dataStart)
  const flags =
    (bytes.readUInt8(box.dataStart + 1) << 16) |
    (bytes.readUInt8(box.dataStart + 2) << 8) |
    bytes.readUInt8(box.dataStart + 3)
  const entryCount = bytes.readUInt32BE(box.dataStart + 4)
  if (entryCount > 256) {
    info.invalid = true
    return
  }
  const largePropIndex = (flags & 1) !== 0
  let offset = box.dataStart + 8
  for (let i = 0; i < entryCount; i += 1) {
    let itemId: number
    if (version < 1) {
      if (offset + 2 > box.end) {
        info.invalid = true
        return
      }
      itemId = bytes.readUInt16BE(offset)
      offset += 2
    } else {
      if (offset + 4 > box.end) {
        info.invalid = true
        return
      }
      itemId = bytes.readUInt32BE(offset)
      offset += 4
    }
    if (offset + 1 > box.end) {
      info.invalid = true
      return
    }
    const assocCount = bytes.readUInt8(offset)
    offset += 1
    const props = info.itemProperties.get(itemId) ?? []
    for (let j = 0; j < assocCount; j += 1) {
      let propIndex: number
      if (largePropIndex) {
        if (offset + 2 > box.end) {
          info.invalid = true
          return
        }
        propIndex = bytes.readUInt16BE(offset) & 0x7fff
        offset += 2
      } else {
        if (offset + 1 > box.end) {
          info.invalid = true
          return
        }
        propIndex = bytes.readUInt8(offset) & 0x7f
        offset += 1
      }
      if (propIndex > 0) props.push(propIndex)
    }
    info.itemProperties.set(itemId, props)
  }
}

function parseAvifMetaBox(
  bytes: Buffer,
  metaBox: IsoBoxHeader,
  totalLimit: number,
  budget: { boxes: number },
): { width: number; height: number } | undefined {
  if (metaBox.end > bytes.length || metaBox.dataStart + 4 > metaBox.end) return undefined
  const info: AvifMetaInfo = {
    ispeByPropertyIndex: new Map(),
    itemProperties: new Map(),
    allIspe: [],
    invalid: false,
  }
  let offset = metaBox.dataStart + 4
  while (offset + 8 <= metaBox.end) {
    budget.boxes += 1
    if (budget.boxes > 256) return undefined
    const child = readIsoBoxHeader(bytes, offset, metaBox.end, totalLimit)
    if (!child || child.end > metaBox.end) return undefined
    if (child.type === 'pitm') {
      parseAvifPitm(bytes, child, info)
    } else if (child.type === 'iprp') {
      let iprpOffset = child.dataStart
      while (iprpOffset + 8 <= child.end) {
        budget.boxes += 1
        if (budget.boxes > 256) return undefined
        const iprpChild = readIsoBoxHeader(bytes, iprpOffset, child.end, totalLimit)
        if (!iprpChild || iprpChild.end > child.end) return undefined
        if (iprpChild.type === 'ipco') {
          parseAvifIpco(bytes, iprpChild, totalLimit, budget, info)
        } else if (iprpChild.type === 'ipma') {
          parseAvifIpma(bytes, iprpChild, info)
        }
        iprpOffset = iprpChild.end
      }
    }
    if (info.invalid) return undefined
    offset = child.end
  }
  if (info.primaryItemId !== undefined) {
    const associated = info.itemProperties.get(info.primaryItemId)
    if (associated) {
      let primaryDims: { width: number; height: number } | undefined
      for (const propIdx of associated) {
        const dims = info.ispeByPropertyIndex.get(propIdx)
        if (dims) {
          if (
            primaryDims &&
            (primaryDims.width !== dims.width || primaryDims.height !== dims.height)
          ) {
            return undefined
          }
          primaryDims = dims
        }
      }
      if (primaryDims) return primaryDims
    }
    return info.allIspe.length === 1 ? info.allIspe[0] : undefined
  }
  return info.allIspe.length === 1 ? info.allIspe[0] : undefined
}

function parseAvifFtyp(bytes: Buffer, totalByteLength: number): IsoBoxHeader | undefined {
  if (bytes.length < 16 || totalByteLength < 16) return undefined
  const ftyp = readIsoBoxHeader(bytes, 0, bytes.length, totalByteLength)
  if (!ftyp || ftyp.type !== 'ftyp' || ftyp.end > bytes.length || ftyp.end - ftyp.dataStart < 8) {
    return undefined
  }
  const majorBrand = bytes.subarray(ftyp.dataStart, ftyp.dataStart + 4).toString('ascii')
  let isAvifBrand = majorBrand === 'avif' || majorBrand === 'avis'
  for (let off = ftyp.dataStart + 8; off + 4 <= ftyp.end; off += 4) {
    const brand = bytes.subarray(off, off + 4).toString('ascii')
    if (brand === 'avif' || brand === 'avis') {
      isAvifBrand = true
      break
    }
  }
  return isAvifBrand ? ftyp : undefined
}

const MAX_AVIF_BOXES = 256

type AvifParseOutcome =
  | { readonly status: 'ok'; readonly header: ParsedRasterImageHeader }
  | { readonly status: 'need_more'; readonly resumeOffset: number; readonly boxesUsed: number }
  | { readonly status: 'invalid' }

function parseAvifOutcome(bytes: Buffer, totalByteLength: number): AvifParseOutcome {
  const ftyp = parseAvifFtyp(bytes, totalByteLength)
  if (!ftyp) return { status: 'invalid' }
  const budget = { boxes: 0 }
  let offset = ftyp.end
  while (offset < totalByteLength) {
    if (offset + 8 > bytes.length) {
      return { status: 'need_more', resumeOffset: offset, boxesUsed: budget.boxes }
    }
    // 64-bit ISO box header crosses the prefix boundary: defer cleanly to handle seek.
    if (bytes.readUInt32BE(offset) === 1 && offset + 16 > bytes.length) {
      return { status: 'need_more', resumeOffset: offset, boxesUsed: budget.boxes }
    }
    budget.boxes += 1
    if (budget.boxes > MAX_AVIF_BOXES) return { status: 'invalid' }
    const box = readIsoBoxHeader(bytes, offset, bytes.length, totalByteLength)
    if (!box) return { status: 'invalid' }
    if (box.type === 'meta') {
      if (box.end > bytes.length) {
        return { status: 'need_more', resumeOffset: offset, boxesUsed: budget.boxes - 1 }
      }
      const dims = parseAvifMetaBox(bytes, box, totalByteLength, budget)
      if (!dims) return { status: 'invalid' }
      return {
        status: 'ok',
        header: {
          mimeType: 'image/avif',
          width: dims.width,
          height: dims.height,
          bytesPerPixel: 4,
        },
      }
    }
    if (box.end > bytes.length) {
      return { status: 'need_more', resumeOffset: box.end, boxesUsed: budget.boxes }
    }
    offset = box.end
  }
  return { status: 'invalid' }
}

function parseAvif(bytes: Buffer, totalByteLength: number): ParsedRasterImageHeader | undefined {
  const outcome = parseAvifOutcome(bytes, totalByteLength)
  return outcome.status === 'ok' ? outcome.header : undefined
}

function parsePngPrefix(
  bytes: Buffer,
  totalByteLength: number,
): ParsedRasterImageHeader | undefined {
  if (
    totalByteLength < 33 ||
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
  const firstLen = bytes.readUInt32BE(8)
  const firstType = bytes.subarray(12, 16).toString('ascii')
  if (firstType !== 'IHDR' || firstLen !== 13) return undefined
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const bitDepth = bytes[24] ?? 0
  const colorType = bytes[25] ?? 255
  if (
    width <= 0 ||
    height <= 0 ||
    !VALID_PNG_BIT_DEPTHS.has(bitDepth) ||
    !VALID_PNG_COLOR_TYPES.has(colorType)
  ) {
    return undefined
  }
  let offset = 33
  while (offset + 12 <= bytes.length) {
    const chunkLen = bytes.readUInt32BE(offset)
    const chunkType = bytes.subarray(offset + 4, offset + 8).toString('ascii')
    const nextOffset = offset + 12 + chunkLen
    if (chunkType === 'IHDR') return undefined
    if (nextOffset > totalByteLength) return undefined
    if (nextOffset > bytes.length) break
    if (chunkType === 'IEND') break
    offset = nextOffset
  }
  return { mimeType: 'image/png', width, height, bytesPerPixel: bitDepth === 16 ? 8 : 4 }
}

function parseJpegPrefix(
  bytes: Buffer,
  totalByteLength: number,
): ParsedRasterImageHeader | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let width = 0
  let height = 0
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) break
    const marker = bytes.readUInt8(offset)
    offset += 1
    if (marker === 0x00) return undefined
    if (marker === 0xd9) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (offset + 2 > bytes.length) break
    const segLen = bytes.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > totalByteLength) return undefined
    if (isJpegSofMarker(marker)) {
      if (segLen < 7 || offset + 7 > bytes.length) return undefined
      const sofHeight = bytes.readUInt16BE(offset + 3)
      const sofWidth = bytes.readUInt16BE(offset + 5)
      if (!sofWidth || !sofHeight) return undefined
      if (width !== 0 && (sofWidth !== width || sofHeight !== height)) return undefined
      width = sofWidth
      height = sofHeight
    }
    if (marker === 0xda) {
      break
    }
    if (offset + segLen > bytes.length) break
    offset += segLen
  }
  if (!width || !height) return undefined
  return { mimeType: 'image/jpeg', width, height, bytesPerPixel: 4 }
}

function parseGifPrefix(
  bytes: Buffer,
  totalByteLength: number,
): ParsedRasterImageHeader | undefined {
  if (bytes.length < 14 || totalByteLength < 14) return undefined
  const header = bytes.subarray(0, 6).toString('ascii')
  if (header !== 'GIF87a' && header !== 'GIF89a') return undefined
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  if (!width || !height) return undefined
  const packed = bytes.readUInt8(10)
  let offset = 13
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1))
  }
  if (offset >= totalByteLength) return undefined
  if (offset < bytes.length) {
    const introducer = bytes.readUInt8(offset)
    if (introducer !== 0x21 && introducer !== 0x2c && introducer !== 0x3b) return undefined
  }
  return { mimeType: 'image/gif', width, height, bytesPerPixel: 4 }
}

function parseWebpPrefix(
  bytes: Buffer,
  totalByteLength: number,
): ParsedRasterImageHeader | undefined {
  if (
    bytes.length < 20 ||
    bytes.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return undefined
  }
  const riffSize = bytes.readUInt32LE(4)
  if (riffSize < 12 || 8 + riffSize > totalByteLength) return undefined
  const firstFourCC = bytes.subarray(12, 16).toString('ascii')
  const firstSize = bytes.readUInt32LE(16)
  const firstData = 20
  if (firstData + firstSize > 8 + riffSize) return undefined
  if (firstFourCC === 'VP8 ' || firstFourCC === 'VP8L') {
    const avail = Math.min(firstSize, bytes.length - firstData)
    const dims =
      firstFourCC === 'VP8 '
        ? parseVp8Bitstream(bytes, firstData, avail)
        : parseVp8lBitstream(bytes, firstData, avail)
    if (!dims) return undefined
    return { mimeType: 'image/webp', width: dims.width, height: dims.height, bytesPerPixel: 4 }
  }
  if (firstFourCC === 'VP8X' && firstSize === 10 && firstData + 10 <= bytes.length) {
    const canvasW = readUInt24LE(bytes, firstData + 4) + 1
    const canvasH = readUInt24LE(bytes, firstData + 7) + 1
    if (!canvasW || !canvasH) return undefined
    return { mimeType: 'image/webp', width: canvasW, height: canvasH, bytesPerPixel: 4 }
  }
  return undefined
}

/** Parses raster image format, structural integrity, and consistent pixel dimensions from complete bounded bytes. */
export function parseRasterImageHeader(bytes: Buffer): ParsedRasterImageHeader | undefined {
  return (
    parsePng(bytes) ??
    parseJpeg(bytes) ??
    parseGif(bytes) ??
    parseWebp(bytes) ??
    parseBmp(bytes, bytes.length) ??
    parseIco(bytes, bytes.length) ??
    parseAvif(bytes, bytes.length)
  )
}

function parseNonAvifRasterPrefix(
  bytes: Buffer,
  totalByteLength: number,
): ParsedRasterImageHeader | undefined {
  return (
    parsePngPrefix(bytes, totalByteLength) ??
    parseJpegPrefix(bytes, totalByteLength) ??
    parseGifPrefix(bytes, totalByteLength) ??
    parseWebpPrefix(bytes, totalByteLength) ??
    parseBmp(bytes, totalByteLength) ??
    parseIco(bytes, totalByteLength)
  )
}

/**
 * Parses raster image format and dimensions from a bounded leading prefix (or full buffer when
 * `bytes.length === totalByteLength`). Used for streaming `imageInspect` and `pact-media://` magic
 * re-verification without copying multi-megabyte files into memory.
 */
export function parseRasterImageHeaderPrefix(
  bytes: Buffer,
  totalByteLength: number,
): ParsedRasterImageHeader | undefined {
  if (totalByteLength <= 0 || bytes.length === 0 || bytes.length > totalByteLength) {
    return undefined
  }
  if (bytes.length === totalByteLength) {
    return parseRasterImageHeader(bytes)
  }
  return parseNonAvifRasterPrefix(bytes, totalByteLength) ?? parseAvif(bytes, totalByteLength)
}

export interface InspectRasterImageFromHandleOptions {
  readonly prefixBytes?: number | undefined
  readonly chunkBytes?: number | undefined
  readonly maxSeekReads?: number | undefined
  readonly maxExtraReadBytes?: number | undefined
  readonly deadlineAt?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface InspectRasterImageFromHandleResult {
  readonly header: ParsedRasterImageHeader | undefined
  readonly prefixBuffer: Buffer
  readonly prefixLength: number
  readonly timedOut?: boolean | undefined
  readonly truncated?: boolean | undefined
}

const DEFAULT_INSPECT_PREFIX_BYTES = 256 * 1024
const DEFAULT_INSPECT_CHUNK_BYTES = 64 * 1024
const DEFAULT_MAX_SEEK_READS = 32
const DEFAULT_MAX_EXTRA_READ_BYTES = 256 * 1024

interface SeekBudget {
  readsRemaining: number
  bytesRemaining: number
}

function isInspectionExpired(
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
): boolean {
  return Boolean(signal?.aborted) || (deadlineAt !== undefined && Date.now() >= deadlineAt)
}

async function readExactRange(
  handle: FileHandle,
  offset: number,
  length: number,
  chunkBytes: number,
  deadlineAt: number | undefined,
  signal: AbortSignal | undefined,
  seekBudget?: SeekBudget,
): Promise<{ buffer: Buffer; bytesRead: number; timedOut: boolean; budgetExceeded?: boolean }> {
  if (isInspectionExpired(deadlineAt, signal)) {
    return { buffer: Buffer.alloc(0), bytesRead: 0, timedOut: true }
  }
  if (seekBudget) {
    const minChunks = Math.max(1, Math.ceil(length / chunkBytes))
    if (length > seekBudget.bytesRemaining || minChunks > seekBudget.readsRemaining) {
      return { buffer: Buffer.alloc(0), bytesRead: 0, timedOut: false, budgetExceeded: true }
    }
  }
  const buffer = Buffer.allocUnsafe(length)
  let totalRead = 0
  while (totalRead < length) {
    if (isInspectionExpired(deadlineAt, signal)) {
      return { buffer, bytesRead: totalRead, timedOut: true }
    }
    const toRead = Math.min(chunkBytes, length - totalRead)
    if (seekBudget) {
      if (seekBudget.readsRemaining <= 0 || toRead > seekBudget.bytesRemaining) {
        return { buffer, bytesRead: totalRead, timedOut: false, budgetExceeded: true }
      }
      seekBudget.readsRemaining -= 1
      seekBudget.bytesRemaining -= toRead
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded chunked read with deadline and seek-budget checks.
    const { bytesRead } = await handle.read(buffer, totalRead, toRead, offset + totalRead)
    if (seekBudget && bytesRead < toRead) {
      seekBudget.bytesRemaining += toRead - bytesRead
    }
    if (isInspectionExpired(deadlineAt, signal)) {
      return { buffer, bytesRead: totalRead + bytesRead, timedOut: true }
    }
    if (!bytesRead) break
    totalRead += bytesRead
  }
  return { buffer, bytesRead: totalRead, timedOut: false }
}

async function seekJpegSofHeader(
  handle: FileHandle,
  prefix: Buffer,
  totalByteLength: number,
  options: {
    readonly chunkBytes: number
    readonly maxSeekReads: number
    readonly maxExtraReadBytes: number
    readonly deadlineAt: number | undefined
    readonly signal: AbortSignal | undefined
  },
): Promise<{ header: ParsedRasterImageHeader | undefined; timedOut: boolean }> {
  if (prefix.length < 4 || prefix[0] !== 0xff || prefix[1] !== 0xd8) {
    return { header: undefined, timedOut: false }
  }
  let offset = 2
  const seekBudget: SeekBudget = {
    readsRemaining: options.maxSeekReads,
    bytesRemaining: options.maxExtraReadBytes,
  }
  let width = 0
  let height = 0
  let segmentsVisited = 0

  while (offset < totalByteLength) {
    if (isInspectionExpired(options.deadlineAt, options.signal)) {
      return { header: undefined, timedOut: true }
    }
    segmentsVisited += 1
    if (segmentsVisited > 4096) return { header: undefined, timedOut: false }

    let segBuf: Buffer
    let localPos: number
    if (offset + 16 <= prefix.length) {
      segBuf = prefix
      localPos = offset
    } else {
      const need = Math.min(32, totalByteLength - offset)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded segment header seek.
      const res = await readExactRange(
        handle,
        offset,
        need,
        options.chunkBytes,
        options.deadlineAt,
        options.signal,
        seekBudget,
      )
      if (res.timedOut) return { header: undefined, timedOut: true }
      if (res.budgetExceeded || res.bytesRead < 2) return { header: undefined, timedOut: false }
      segBuf = res.buffer.subarray(0, res.bytesRead)
      localPos = 0
    }

    if (segBuf.readUInt8(localPos) !== 0xff) return { header: undefined, timedOut: false }
    while (localPos < segBuf.length && segBuf.readUInt8(localPos) === 0xff) {
      localPos += 1
      offset += 1
    }
    if (localPos >= segBuf.length) {
      if (offset >= totalByteLength) break
      continue
    }
    const marker = segBuf.readUInt8(localPos)
    localPos += 1
    offset += 1
    if (marker === 0x00) return { header: undefined, timedOut: false }
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue

    if (localPos + 2 > segBuf.length) {
      if (offset + 2 > totalByteLength) return { header: undefined, timedOut: false }
      const need = Math.min(16, totalByteLength - offset)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded segment length read.
      const res = await readExactRange(
        handle,
        offset,
        need,
        options.chunkBytes,
        options.deadlineAt,
        options.signal,
        seekBudget,
      )
      if (res.timedOut) return { header: undefined, timedOut: true }
      if (res.budgetExceeded || res.bytesRead < 2) return { header: undefined, timedOut: false }
      segBuf = res.buffer.subarray(0, res.bytesRead)
      localPos = 0
    }

    const segLen = segBuf.readUInt16BE(localPos)
    if (segLen < 2 || offset + segLen > totalByteLength)
      return { header: undefined, timedOut: false }
    if (isJpegSofMarker(marker)) {
      if (segLen < 7) return { header: undefined, timedOut: false }
      if (localPos + 7 > segBuf.length) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded SOF read.
        const res = await readExactRange(
          handle,
          offset,
          7,
          options.chunkBytes,
          options.deadlineAt,
          options.signal,
          seekBudget,
        )
        if (res.timedOut) return { header: undefined, timedOut: true }
        if (res.budgetExceeded || res.bytesRead < 7) return { header: undefined, timedOut: false }
        segBuf = res.buffer
        localPos = 0
      }
      const sofHeight = segBuf.readUInt16BE(localPos + 3)
      const sofWidth = segBuf.readUInt16BE(localPos + 5)
      if (!sofWidth || !sofHeight) return { header: undefined, timedOut: false }
      if (width !== 0 && (sofWidth !== width || sofHeight !== height)) {
        return { header: undefined, timedOut: false }
      }
      width = sofWidth
      height = sofHeight
      break
    }
    offset += segLen
  }

  if (!width || !height) return { header: undefined, timedOut: false }
  return {
    header: { mimeType: 'image/jpeg', width, height, bytesPerPixel: 4 },
    timedOut: false,
  }
}

async function seekAvifMetaHeader(
  handle: FileHandle,
  prefix: Buffer,
  totalByteLength: number,
  resumeOffset: number,
  initialBoxes: number,
  options: {
    readonly chunkBytes: number
    readonly maxSeekReads: number
    readonly maxExtraReadBytes: number
    readonly deadlineAt: number | undefined
    readonly signal: AbortSignal | undefined
  },
): Promise<{ header: ParsedRasterImageHeader | undefined; timedOut: boolean }> {
  let offset = resumeOffset
  const boxBudget = { boxes: initialBoxes }
  const seekBudget: SeekBudget = {
    readsRemaining: options.maxSeekReads,
    bytesRemaining: options.maxExtraReadBytes,
  }

  while (offset + 8 <= totalByteLength) {
    if (isInspectionExpired(options.deadlineAt, options.signal)) {
      return { header: undefined, timedOut: true }
    }
    boxBudget.boxes += 1
    if (boxBudget.boxes > MAX_AVIF_BOXES) return { header: undefined, timedOut: false }

    let headerBuf: Buffer
    let localOffset: number
    const prefixHasFullHeader =
      offset + 16 <= prefix.length ||
      (offset + 8 <= prefix.length && prefix.readUInt32BE(offset) !== 1)
    if (prefixHasFullHeader) {
      headerBuf = prefix
      localOffset = offset
    } else {
      const need = Math.min(16, totalByteLength - offset)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded ISO box header seek.
      const res = await readExactRange(
        handle,
        offset,
        need,
        options.chunkBytes,
        options.deadlineAt,
        options.signal,
        seekBudget,
      )
      if (res.timedOut) return { header: undefined, timedOut: true }
      if (res.budgetExceeded || res.bytesRead < 8) return { header: undefined, timedOut: false }
      headerBuf = res.buffer.subarray(0, res.bytesRead)
      localOffset = 0
    }

    const remainingLimit = localOffset === 0 ? totalByteLength - offset : totalByteLength
    const box = readIsoBoxHeader(headerBuf, localOffset, headerBuf.length, remainingLimit)
    if (!box) return { header: undefined, timedOut: false }
    const boxSize = box.end - localOffset
    const fileEnd = offset + boxSize
    if (fileEnd <= offset || fileEnd > totalByteLength)
      return { header: undefined, timedOut: false }

    if (box.type === 'meta') {
      let metaBuf: Buffer
      if (fileEnd <= prefix.length) {
        metaBuf = prefix.subarray(offset, fileEnd)
      } else {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded meta box read.
        const res = await readExactRange(
          handle,
          offset,
          boxSize,
          options.chunkBytes,
          options.deadlineAt,
          options.signal,
          seekBudget,
        )
        if (res.timedOut) return { header: undefined, timedOut: true }
        if (res.budgetExceeded || res.bytesRead !== boxSize) {
          return { header: undefined, timedOut: false }
        }
        metaBuf = res.buffer
      }
      if (isInspectionExpired(options.deadlineAt, options.signal)) {
        return { header: undefined, timedOut: true }
      }
      const metaHeader = readIsoBoxHeader(metaBuf, 0, metaBuf.length, metaBuf.length)
      if (!metaHeader) return { header: undefined, timedOut: false }
      const dims = parseAvifMetaBox(metaBuf, metaHeader, metaBuf.length, boxBudget)
      if (!dims) return { header: undefined, timedOut: false }
      return {
        header: {
          mimeType: 'image/avif',
          width: dims.width,
          height: dims.height,
          bytesPerPixel: 4,
        },
        timedOut: false,
      }
    }
    offset = fileEnd
  }
  return { header: undefined, timedOut: false }
}

/**
 * Reads a bounded leading prefix from an open image handle and validates format/dimensions.
 * Falls back to bounded segment/box seeking for valid JPEG (large EXIF/ICC before SOF) and
 * AVIF (`mdat` before `meta`) without loading the entire multi-megabyte image into memory.
 */
export async function inspectRasterImageFromHandle(
  handle: FileHandle,
  totalByteLength: number,
  options: InspectRasterImageFromHandleOptions = {},
): Promise<InspectRasterImageFromHandleResult> {
  const prefixCap = options.prefixBytes ?? DEFAULT_INSPECT_PREFIX_BYTES
  const chunkBytes = options.chunkBytes ?? DEFAULT_INSPECT_CHUNK_BYTES
  const targetPrefix = Math.min(totalByteLength, prefixCap)
  const initial = await readExactRange(
    handle,
    0,
    targetPrefix,
    chunkBytes,
    options.deadlineAt,
    options.signal,
  )
  if (initial.timedOut) {
    return {
      header: undefined,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
      timedOut: true,
    }
  }
  if (initial.bytesRead !== targetPrefix) {
    return {
      header: undefined,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
      truncated: true,
    }
  }
  if (isInspectionExpired(options.deadlineAt, options.signal)) {
    return {
      header: undefined,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
      timedOut: true,
    }
  }
  const prefixSlice = initial.buffer.subarray(0, initial.bytesRead)
  if (initial.bytesRead === totalByteLength) {
    return {
      header: parseRasterImageHeader(prefixSlice),
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
    }
  }
  const fastNonAvifHeader = parseNonAvifRasterPrefix(prefixSlice, totalByteLength)
  if (fastNonAvifHeader) {
    return {
      header: fastNonAvifHeader,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
    }
  }
  if (isInspectionExpired(options.deadlineAt, options.signal)) {
    return {
      header: undefined,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
      timedOut: true,
    }
  }

  const seekOptions = {
    chunkBytes,
    maxSeekReads: options.maxSeekReads ?? DEFAULT_MAX_SEEK_READS,
    maxExtraReadBytes: options.maxExtraReadBytes ?? DEFAULT_MAX_EXTRA_READ_BYTES,
    deadlineAt: options.deadlineAt,
    signal: options.signal,
  }
  if (prefixSlice.length >= 2 && prefixSlice[0] === 0xff && prefixSlice[1] === 0xd8) {
    const sought = await seekJpegSofHeader(handle, prefixSlice, totalByteLength, seekOptions)
    return {
      header: sought.header,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
      ...(sought.timedOut ? { timedOut: true } : {}),
    }
  }
  // Parse AVIF prefix EXACTLY ONCE so invalid/over-budget prefixes stop at <=256 box parses
  // and `need_more` resumes directly at `resumeOffset` sharing the exact `boxesUsed` budget.
  const avifOutcome = parseAvifOutcome(prefixSlice, totalByteLength)
  if (avifOutcome.status !== 'need_more') {
    return {
      header: avifOutcome.status === 'ok' ? avifOutcome.header : undefined,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
    }
  }
  if (isInspectionExpired(options.deadlineAt, options.signal)) {
    return {
      header: undefined,
      prefixBuffer: initial.buffer,
      prefixLength: initial.bytesRead,
      timedOut: true,
    }
  }
  const soughtAvif = await seekAvifMetaHeader(
    handle,
    prefixSlice,
    totalByteLength,
    avifOutcome.resumeOffset,
    avifOutcome.boxesUsed,
    seekOptions,
  )
  return {
    header: soughtAvif.header,
    prefixBuffer: initial.buffer,
    prefixLength: initial.bytesRead,
    ...(soughtAvif.timedOut ? { timedOut: true } : {}),
  }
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
