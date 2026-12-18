import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  extensionMimeTypeForLocalImage,
  isLocalImagePath,
  normalizeLocalMediaPath,
} from '@pact/contracts'

import {
  inspectRasterImageFromHandle,
  parseRasterImageHeader,
  withinRasterDecodeBudget,
} from './raster-image-header'
import { remarkKeepWindowsPaths } from './remark-windows-paths'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

function makeBox(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function makeFullBox(type: string, version: number, flags: number, payload: Buffer): Buffer {
  const vf = Buffer.alloc(4)
  vf.writeUInt8(version, 0)
  vf.writeUInt8((flags >>> 16) & 0xff, 1)
  vf.writeUInt8((flags >>> 8) & 0xff, 2)
  vf.writeUInt8(flags & 0xff, 3)
  return makeBox(type, Buffer.concat([vf, payload]))
}

function makeIspeBox(width: number, height: number): Buffer {
  const body = Buffer.alloc(8)
  body.writeUInt32BE(width, 0)
  body.writeUInt32BE(height, 4)
  return makeFullBox('ispe', 0, 0, body)
}

/**
 * Constructs a minimal structurally valid AVIF (ISOBMFF) with two `ispe` properties:
 * - property index 1: thumbnail 64x64 (associated with item 1)
 * - property index 2: primary image 640x480 (associated with primary item `pitm = 2`)
 * Optionally places a large `mdat` box BEFORE `meta` to verify bounded box-seeking.
 */
function buildAvifFixture(options: { mdatBeforeMetaBytes?: number } = {}): Buffer {
  const ftyp = makeBox('ftyp', Buffer.from('avif\0\0\0\0mif1avif', 'ascii'))
  const hdlrPayload = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from('pict', 'ascii'),
    Buffer.alloc(13),
  ])
  const hdlr = makeFullBox('hdlr', 0, 0, hdlrPayload)
  const pitmPayload = Buffer.alloc(2)
  pitmPayload.writeUInt16BE(2, 0) // primary item ID = 2
  const pitm = makeFullBox('pitm', 0, 0, pitmPayload)

  const ipco = makeBox('ipco', Buffer.concat([makeIspeBox(64, 64), makeIspeBox(640, 480)]))
  // ipma version 0, flags 0: entryCount = 2 -> item 1 uses prop #1 (64x64), item 2 uses prop #2 (640x480)
  const ipmaPayload = Buffer.from([
    0x00,
    0x00,
    0x00,
    0x02, // entry_count = 2
    0x00,
    0x01,
    0x01,
    0x81, // item_id = 1, assoc_count = 1, essential + prop 1
    0x00,
    0x02,
    0x01,
    0x82, // item_id = 2, assoc_count = 1, essential + prop 2
  ])
  const ipma = makeFullBox('ipma', 0, 0, ipmaPayload)
  const iprp = makeBox('iprp', Buffer.concat([ipco, ipma]))
  const meta = makeFullBox('meta', 0, 0, Buffer.concat([hdlr, pitm, iprp]))

  const mdatBytes = options.mdatBeforeMetaBytes ?? 16
  const mdat = makeBox('mdat', Buffer.alloc(mdatBytes, 0x55))
  return options.mdatBeforeMetaBytes
    ? Buffer.concat([ftyp, mdat, meta])
    : Buffer.concat([ftyp, meta, mdat])
}

/** Builds a minimal valid BMP (BITMAPINFOHEADER, 24bpp, 3x2). */
function buildBmpFixture(width: number, height: number): Buffer {
  const rowStride = Math.ceil((width * 3) / 4) * 4
  const pixelBytes = rowStride * Math.abs(height)
  const fileSize = 54 + pixelBytes
  const buf = Buffer.alloc(fileSize)
  buf.write('BM', 0, 'ascii')
  buf.writeUInt32LE(fileSize, 2)
  buf.writeUInt32LE(54, 10) // pixel data offset
  buf.writeUInt32LE(40, 14) // DIB header size
  buf.writeInt32LE(width, 18)
  buf.writeInt32LE(height, 22)
  buf.writeUInt16LE(1, 26) // planes
  buf.writeUInt16LE(24, 28) // bpp
  buf.writeUInt32LE(0, 30) // BI_RGB
  buf.writeUInt32LE(pixelBytes, 34)
  return buf
}

/** Builds a minimal valid ICO with a 16x16 PNG-backed entry and a 256x256 (0-encoded) BMP-DIB entry. */
function buildIcoFixture(): Buffer {
  const dirHeader = Buffer.alloc(6)
  dirHeader.writeUInt16LE(0, 0) // reserved
  dirHeader.writeUInt16LE(1, 2) // type = ICO
  dirHeader.writeUInt16LE(2, 4) // 2 images

  // 40-byte BITMAPINFOHEADER for 256x256 icon (biHeight = 512 includes XOR + AND mask)
  const dib = Buffer.alloc(40)
  dib.writeUInt32LE(40, 0)
  dib.writeInt32LE(256, 4)
  dib.writeInt32LE(512, 8)
  dib.writeUInt16LE(1, 12)
  dib.writeUInt16LE(32, 14)

  const dataOffset1 = 6 + 32
  const dataOffset2 = dataOffset1 + TINY_PNG.length
  const entry1 = Buffer.alloc(16)
  entry1.writeUInt8(16, 0)
  entry1.writeUInt8(16, 1)
  entry1.writeUInt16LE(1, 4)
  entry1.writeUInt16LE(32, 6)
  entry1.writeUInt32LE(TINY_PNG.length, 8)
  entry1.writeUInt32LE(dataOffset1, 12)

  const entry2 = Buffer.alloc(16)
  entry2.writeUInt8(0, 0) // 0 means 256px in ICO spec
  entry2.writeUInt8(0, 1)
  entry2.writeUInt16LE(1, 4)
  entry2.writeUInt16LE(32, 6)
  entry2.writeUInt32LE(dib.length, 8)
  entry2.writeUInt32LE(dataOffset2, 12)

  return Buffer.concat([dirHeader, entry1, entry2, TINY_PNG, dib])
}

/** Builds a minimal valid VP8L WebP (12x8). */
function buildWebpFixture(width: number, height: number): Buffer {
  const vp8lData = Buffer.alloc(5)
  vp8lData.writeUInt8(0x2f, 0)
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  vp8lData.writeUInt32LE(packed >>> 0, 1)
  const chunk = Buffer.alloc(8 + 6) // 5 bytes + 1 padding byte
  chunk.write('VP8L', 0, 'ascii')
  chunk.writeUInt32LE(5, 4)
  vp8lData.copy(chunk, 8)

  const riff = Buffer.alloc(12)
  riff.write('RIFF', 0, 'ascii')
  riff.writeUInt32LE(4 + chunk.length, 4)
  riff.write('WEBP', 8, 'ascii')
  return Buffer.concat([riff, chunk])
}

/** Builds a valid JPEG with optional >256 KiB APP2/ICC segments before SOF0. */
function buildJpegFixture(width: number, height: number, appSegmentCount = 0): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])]
  for (let i = 0; i < appSegmentCount; i += 1) {
    const payloadLen = 60_000
    const seg = Buffer.alloc(4 + payloadLen)
    seg[0] = 0xff
    seg[1] = 0xe2 // APP2
    seg.writeUInt16BE(payloadLen + 2, 2)
    parts.push(seg)
  }
  const sof0 = Buffer.alloc(19)
  sof0[0] = 0xff
  sof0[1] = 0xc0
  sof0.writeUInt16BE(17, 2)
  sof0[4] = 8
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0[9] = 3
  parts.push(sof0)
  // Minimal SOS + EOI
  parts.push(
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9]),
  )
  return Buffer.concat(parts)
}

let tempDir: string

beforeEach(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'pact-raster-header-'))
})

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('Raster image header parser & bounded handle seeking', () => {
  it('parses all 7 supported raster formats including AVIF primary pitm+ipma+ipco, BMP, and 256px ICO', () => {
    expect(parseRasterImageHeader(TINY_PNG)).toEqual({
      mimeType: 'image/png',
      width: 1,
      height: 1,
      bytesPerPixel: 4,
    })
    expect(parseRasterImageHeader(buildJpegFixture(320, 240))).toEqual({
      mimeType: 'image/jpeg',
      width: 320,
      height: 240,
      bytesPerPixel: 4,
    })
    expect(parseRasterImageHeader(buildWebpFixture(12, 8))).toEqual({
      mimeType: 'image/webp',
      width: 12,
      height: 8,
      bytesPerPixel: 4,
    })
    expect(parseRasterImageHeader(TINY_GIF)).toEqual({
      mimeType: 'image/gif',
      width: 1,
      height: 1,
      bytesPerPixel: 4,
    })
    // AVIF must pick primary item (pitm=2 -> prop #2 = 640x480), NOT thumbnail prop #1 (64x64)
    expect(parseRasterImageHeader(buildAvifFixture())).toEqual({
      mimeType: 'image/avif',
      width: 640,
      height: 480,
      bytesPerPixel: 4,
    })
    expect(parseRasterImageHeader(buildBmpFixture(120, 80))).toEqual({
      mimeType: 'image/bmp',
      width: 120,
      height: 80,
      bytesPerPixel: 4,
    })
    expect(parseRasterImageHeader(buildIcoFixture())).toEqual({
      mimeType: 'image/x-icon',
      width: 256,
      height: 256,
      bytesPerPixel: 4,
    })

    // Decode budget rejects pixel bombs and accepts normal images
    expect(withinRasterDecodeBudget(1024, { width: 1920, height: 1080, bytesPerPixel: 4 })).toBe(
      true,
    )
    expect(
      withinRasterDecodeBudget(1024, { width: 10_000, height: 10_000, bytesPerPixel: 4 }),
    ).toBe(false)
  })

  it('seeks cleanly over >256 KiB JPEG APP/ICC segments and AVIF mdat-before-meta without reading the entire file into memory', async () => {
    const bigJpeg = buildJpegFixture(1280, 720, 5) // ~300 KiB APP2 before SOF0
    const jpegPath = join(tempDir, 'large-exif.jpg')
    await fs.writeFile(jpegPath, bigJpeg)

    const jpegHandle = await fs.open(jpegPath, 'r')
    try {
      const inspected = await inspectRasterImageFromHandle(jpegHandle, bigJpeg.length, {
        prefixBytes: 64 * 1024,
      })
      expect(inspected.header).toEqual({
        mimeType: 'image/jpeg',
        width: 1280,
        height: 720,
        bytesPerPixel: 4,
      })
      expect(inspected.prefixLength).toBe(64 * 1024)
    } finally {
      await jpegHandle.close()
    }

    const bigAvif = buildAvifFixture({ mdatBeforeMetaBytes: 300 * 1024 })
    const avifPath = join(tempDir, 'mdat-first.avif')
    await fs.writeFile(avifPath, bigAvif)

    const avifHandle = await fs.open(avifPath, 'r')
    try {
      const inspected = await inspectRasterImageFromHandle(avifHandle, bigAvif.length, {
        prefixBytes: 64 * 1024,
      })
      expect(inspected.header).toEqual({
        mimeType: 'image/avif',
        width: 640,
        height: 480,
        bytesPerPixel: 4,
      })
      expect(inspected.prefixLength).toBe(64 * 1024)
    } finally {
      await avifHandle.close()
    }
  })

  it('rejects AVIF box floods within single-pass 256-box cap, strictly enforces maxSeekReads, and checks post-read deadlineAt', async () => {
    // 1. AVIF with 320 leading `free` boxes before `meta` -> rejected cleanly (exceeds 256-box cap)
    const ftyp = makeBox('ftyp', Buffer.from('avif\0\0\0\0mif1avif', 'ascii'))
    const freeBoxes = Array.from({ length: 320 }, () => makeBox('free', Buffer.alloc(0)))
    const validAvif = buildAvifFixture()
    const metaStart = validAvif.indexOf('meta') - 4
    const floodedAvif = Buffer.concat([ftyp, ...freeBoxes, validAvif.subarray(metaStart)])
    expect(parseRasterImageHeader(floodedAvif)).toBeUndefined()

    // 2. maxSeekReads=1 strictly bounds additional handle.read calls beyond the initial prefix read
    const bigJpeg = buildJpegFixture(1280, 720, 6) // 6 x 60 KiB APP2 segments
    const jpegPath = join(tempDir, 'seek-cap.jpg')
    await fs.writeFile(jpegPath, bigJpeg)
    const realHandle = await fs.open(jpegPath, 'r')
    const readSpy = vi.spyOn(realHandle, 'read')
    try {
      const capped = await inspectRasterImageFromHandle(realHandle, bigJpeg.length, {
        prefixBytes: 64 * 1024,
        maxSeekReads: 1,
      })
      expect(capped.header).toBeUndefined()
      // 1 initial prefix read + at most 1 seek read = <= 2 total handle.read calls
      expect(readSpy.mock.calls.length).toBeLessThanOrEqual(2)
    } finally {
      readSpy.mockRestore()
      await realHandle.close()
    }

    // 3. Post-read expired deadlineAt reports timedOut=true
    const tinyPath = join(tempDir, 'deadline-check.png')
    await fs.writeFile(tinyPath, TINY_PNG)
    const tinyHandle = await fs.open(tinyPath, 'r')
    let now = 10_000
    const origRead = tinyHandle.read.bind(tinyHandle)
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const slowReadSpy = vi.spyOn(tinyHandle, 'read').mockImplementation(async (...args) => {
      now += 500
      return origRead(...args)
    })
    try {
      const timedOut = await inspectRasterImageFromHandle(tinyHandle, TINY_PNG.length, {
        deadlineAt: 10_100,
      })
      expect(timedOut.timedOut).toBe(true)
      expect(timedOut.header).toBeUndefined()
    } finally {
      slowReadSpy.mockRestore()
      nowSpy.mockRestore()
      await tinyHandle.close()
    }
  })
})

describe('Local media path normalization & Windows remark plugin', () => {
  it('normalizes Windows backslash paths, file:///, and sandbox:/ while failing closed on UNC, remote hosts, and Windows device names', () => {
    expect(
      normalizeLocalMediaPath('C:\\git-repos\\Pact-public\\.pact-data\\shot.png', {
        literalPath: true,
      }),
    ).toBe('C:\\git-repos\\Pact-public\\.pact-data\\shot.png')
    expect(normalizeLocalMediaPath('file:///C:/Users/dev/my%20shot.avif')).toBe(
      'C:/Users/dev/my shot.avif',
    )
    expect(normalizeLocalMediaPath('sandbox:/tmp/work/chart.bmp')).toBe('/tmp/work/chart.bmp')
    expect(normalizeLocalMediaPath('sandbox:///tmp/work/icon.ico')).toBe('/tmp/work/icon.ico')
    expect(extensionMimeTypeForLocalImage('assets/logo.avif')).toBe('image/avif')
    expect(extensionMimeTypeForLocalImage('assets/favicon.ico')).toBe('image/x-icon')
    expect(isLocalImagePath('assets/diagram.svg')).toBe(true)

    for (const forbidden of [
      '\\\\server\\share\\shot.png',
      '\\\\?\\C:\\shot.png',
      'file://evil.example/share/shot.png',
      'sandbox://evil.example/shot.png',
      'https://example.com/shot.png',
      'C:\\repo\\CON.png',
      'C:\\repo\\NUL\\shot.png',
    ]) {
      expect(normalizeLocalMediaPath(forbidden)).toBeUndefined()
    }
  })

  it('preserves literal backslashes in Windows destinations inside remarkKeepWindowsPaths', () => {
    const processorData: { fromMarkdownExtensions?: unknown[] } = {}
    remarkKeepWindowsPaths.call({ data: () => processorData })
    expect(processorData.fromMarkdownExtensions).toHaveLength(1)

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Inspecting remark fromMarkdownExtension exit handler registered by remarkKeepWindowsPaths.
    const ext = processorData.fromMarkdownExtensions![0] as {
      exit: {
        resourceDestinationString: (
          this: {
            stack: Array<{ url?: string }>
            resume: () => string
            sliceSerialize: (t: { type: string }) => string
          },
          token: { type: string },
        ) => void
      }
    }

    const winNode: { url?: string } = {}
    ext.exit.resourceDestinationString.call(
      {
        stack: [winNode],
        resume: () => 'C:git-reposPact-public.pact-data_shot-1.png',
        sliceSerialize: () => 'C:\\git-repos\\Pact-public\\.pact-data\\_shot\\-1&amp;2.png',
      },
      { type: 'resourceDestinationString' },
    )
    expect(winNode.url).toBe('C:\\git-repos\\Pact-public\\.pact-data\\_shot\\-1&2.png')

    // Non-Windows URLs keep CommonMark resumed value unchanged
    const webNode: { url?: string } = {}
    ext.exit.resourceDestinationString.call(
      {
        stack: [webNode],
        resume: () => 'https://example.com/a_(1).png',
        sliceSerialize: () => 'https://example.com/a_\\(1\\).png',
      },
      { type: 'resourceDestinationString' },
    )
    expect(webNode.url).toBe('https://example.com/a_(1).png')
  })
})
