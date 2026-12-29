import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

import { computeMachoPreSignatureSha256 } from './macho-pre-signature'

async function loadBuildMachoHelper(): Promise<(bytes: Buffer, arch: string) => string | null> {
  const url = pathToFileURL(
    resolve(import.meta.dirname, '../../build/agy-sqlite-file-resource.mjs'),
  ).href
  const mod: unknown = await import(url)
  const fn: unknown =
    mod && typeof mod === 'object' ? Reflect.get(mod, 'computeMachoPreSignatureSha256') : undefined
  if (typeof fn !== 'function') {
    throw new Error('Expected computeMachoPreSignatureSha256 export from build helper')
  }
  return (bytes: Buffer, arch: string) => {
    const out: unknown = Reflect.apply(fn, undefined, [bytes, arch])
    return typeof out === 'string' ? out : null
  }
}

function makeSyntheticMacho64(options: {
  arch?: 'arm64' | 'x64'
  signatureBytes?: number
  trailingZeroPadding?: number
  trailingNonZero?: boolean
  duplicateLinkedit?: boolean
  signaturePayloadByte?: number
}): Buffer {
  const arch = options.arch ?? 'arm64'
  const cpuType = arch === 'arm64' ? 0x0100000c : 0x01000007
  const linkeditCmdSize = 72
  const codeSigCmdSize = 16
  const ncmds = options.duplicateLinkedit ? 3 : 2
  const sizeofcmds = linkeditCmdSize * (options.duplicateLinkedit ? 2 : 1) + codeSigCmdSize
  const headerAndCmds = 32 + sizeofcmds
  const bodySize = 64
  const sigOffset = headerAndCmds + bodySize
  const sigSize = options.signatureBytes ?? 32
  const pad = options.trailingZeroPadding ?? 0
  const totalSize = sigOffset + sigSize + pad

  const buf = Buffer.alloc(totalSize, 0)
  buf.writeUInt32LE(0xfeedfacf, 0)
  buf.writeUInt32LE(cpuType, 4)
  buf.writeUInt32LE(ncmds, 16)
  buf.writeUInt32LE(sizeofcmds, 20)

  let off = 32
  const writeLinkedit = () => {
    buf.writeUInt32LE(0x19, off)
    buf.writeUInt32LE(linkeditCmdSize, off + 4)
    buf.write('__LINKEDIT', off + 8, 'ascii')
    buf.writeBigUInt64LE(BigInt(totalSize), off + 32) // vmsize
    buf.writeBigUInt64LE(BigInt(headerAndCmds), off + 40) // fileoff
    buf.writeBigUInt64LE(BigInt(totalSize - headerAndCmds), off + 48) // filesize
    off += linkeditCmdSize
  }
  writeLinkedit()
  if (options.duplicateLinkedit) writeLinkedit()

  buf.writeUInt32LE(0x1d, off)
  buf.writeUInt32LE(codeSigCmdSize, off + 4)
  buf.writeUInt32LE(sigOffset, off + 8)
  buf.writeUInt32LE(sigSize, off + 12)

  // Fill deterministic code body and variable signature payload.
  for (let i = headerAndCmds; i < sigOffset; i += 1) buf[i] = (i * 31) & 0xff
  buf.fill(options.signaturePayloadByte ?? 0xab, sigOffset, sigOffset + sigSize)
  if (options.trailingNonZero && pad > 0) buf[totalSize - 1] = 0x01
  return buf
}

describe('W7 shared runtime computeMachoPreSignatureSha256', () => {
  it('matches build-side helper across valid arm64/x64 binaries and is invariant across signature re-signing', async () => {
    const buildComputeMachoPreSignatureSha256 = await loadBuildMachoHelper()
    for (const arch of ['arm64', 'x64'] as const) {
      const signedA = makeSyntheticMacho64({ arch, signatureBytes: 32, signaturePayloadByte: 0x11 })
      const signedB = makeSyntheticMacho64({
        arch,
        signatureBytes: 64,
        trailingZeroPadding: 8,
        signaturePayloadByte: 0xee,
      })

      const hashA = computeMachoPreSignatureSha256(signedA, arch)
      const hashB = computeMachoPreSignatureSha256(signedB, arch)
      expect(hashA).toMatch(/^[a-f0-9]{64}$/u)
      expect(hashA).toBe(hashB)
      expect(hashA).toBe(buildComputeMachoPreSignatureSha256(signedA, arch))
      expect(hashB).toBe(buildComputeMachoPreSignatureSha256(signedB, arch))
    }
  })

  it('rejects wrong arch, truncated buffers, duplicate __LINKEDIT, and non-zero trailing padding identically to build-side helper', async () => {
    const buildComputeMachoPreSignatureSha256 = await loadBuildMachoHelper()
    const cases: Array<[Buffer, string]> = [
      [Buffer.alloc(16), 'arm64'],
      [makeSyntheticMacho64({ arch: 'arm64' }), 'x64'],
      [makeSyntheticMacho64({ arch: 'arm64' }), 'riscv64'],
      [makeSyntheticMacho64({ arch: 'arm64', duplicateLinkedit: true }), 'arm64'],
      [
        makeSyntheticMacho64({ arch: 'arm64', trailingZeroPadding: 4, trailingNonZero: true }),
        'arm64',
      ],
      [makeSyntheticMacho64({ arch: 'arm64', trailingZeroPadding: 16 }), 'arm64'],
    ]
    for (const [sample, arch] of cases) {
      expect(computeMachoPreSignatureSha256(sample, arch)).toBeNull()
      expect(buildComputeMachoPreSignatureSha256(sample, arch)).toBeNull()
    }
  })
})
