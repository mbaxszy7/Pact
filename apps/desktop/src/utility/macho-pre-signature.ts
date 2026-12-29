import { createHash } from 'node:crypto'

const LC_SEGMENT_64 = 0x19
const LC_CODE_SIGNATURE = 0x1d
const MAX_MACHO_LOAD_COMMANDS = 1024
const LINKEDIT_SEGNAME = Buffer.from('__LINKEDIT\0\0\0\0\0\0', 'ascii')

export function computeMachoPreSignatureSha256(bytes: Buffer, arch: string): string | null {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength < 32) return null
  const expectedCpu = arch === 'arm64' ? 0x0100000c : arch === 'x64' ? 0x01000007 : 0
  if (expectedCpu === 0) return null
  if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== expectedCpu) {
    return null
  }
  const ncmds = bytes.readUInt32LE(16)
  const sizeofcmds = bytes.readUInt32LE(20)
  if (
    ncmds === 0 ||
    ncmds > MAX_MACHO_LOAD_COMMANDS ||
    sizeofcmds < 16 ||
    sizeofcmds > bytes.byteLength - 32
  ) {
    return null
  }
  const commandsEnd = 32 + sizeofcmds
  let offset = 32
  let linkeditOffset = -1
  let linkeditFileoff = 0n
  let linkeditFilesize = 0n
  let codeSigOffset = -1
  let dataoff = 0
  let datasize = 0

  for (let i = 0; i < ncmds; i += 1) {
    if (offset + 8 > commandsEnd) return null
    const cmd = bytes.readUInt32LE(offset)
    const cmdsize = bytes.readUInt32LE(offset + 4)
    if (cmdsize < 8 || cmdsize % 8 !== 0 || cmdsize > commandsEnd - offset) return null
    if (cmd === LC_SEGMENT_64) {
      if (cmdsize < 72) return null
      if (bytes.subarray(offset + 8, offset + 24).equals(LINKEDIT_SEGNAME)) {
        if (linkeditOffset !== -1) return null
        linkeditOffset = offset
        linkeditFileoff = bytes.readBigUInt64LE(offset + 40)
        linkeditFilesize = bytes.readBigUInt64LE(offset + 48)
      }
    } else if (cmd === LC_CODE_SIGNATURE) {
      if (cmdsize !== 16 || codeSigOffset !== -1) return null
      codeSigOffset = offset
      dataoff = bytes.readUInt32LE(offset + 8)
      datasize = bytes.readUInt32LE(offset + 12)
    }
    offset += cmdsize
  }

  if (linkeditOffset === -1 || codeSigOffset === -1) return null
  if (
    dataoff < commandsEnd ||
    datasize === 0 ||
    dataoff > bytes.byteLength ||
    datasize > bytes.byteLength - dataoff
  ) {
    return null
  }
  const totalBig = BigInt(bytes.byteLength)
  if (BigInt(dataoff) < linkeditFileoff || linkeditFileoff + linkeditFilesize !== totalBig) {
    return null
  }
  const trailing = bytes.byteLength - (dataoff + datasize)
  if (trailing < 0 || trailing >= 16) return null
  for (let i = dataoff + datasize; i < bytes.byteLength; i += 1) {
    if (bytes[i] !== 0) return null
  }

  const normalized = Buffer.from(bytes.subarray(0, dataoff))
  normalized.fill(0, linkeditOffset + 32, linkeditOffset + 40)
  normalized.fill(0, linkeditOffset + 48, linkeditOffset + 56)
  normalized.fill(0, codeSigOffset + 8, codeSigOffset + 16)
  return createHash('sha256').update(normalized).digest('hex')
}
