import { Transform, type TransformCallback } from 'node:stream'

// Only account for framing. StreamMessageReader owns decoding and delivery.
export class HeaderLengthGuard extends Transform {
  private header = ''
  private remaining = 0
  private unsettled = 0
  private readonly frames: number[] = []
  settled() {
    this.unsettled -= this.frames.shift() ?? 0
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    for (let i = 0; i < chunk.length;) {
      if (this.remaining) {
        const n = Math.min(chunk.length - i, this.remaining)
        this.remaining -= n
        i += n
        continue
      }
      this.header += String.fromCharCode(chunk[i++]!)
      if (this.header.length > 8192) return done(new Error('LSP header overflow'))
      if (!this.header.endsWith('\r\n\r\n')) continue
      const fields = this.header.slice(0, -4).split('\r\n')
      const lengths = fields.filter((f) => /^content-length:/iu.test(f))
      const length = Number(/^content-length:[ \t]*([0-9]+)[ \t]*$/iu.exec(lengths[0] ?? '')?.[1])
      if (
        fields.some((f) => !/^[-\w]+:[\t -~]*$/u.test(f)) ||
        lengths.length !== 1 ||
        !(length > 0 && length <= 16 * 1024 * 1024)
      )
        return done(new Error('Invalid LSP header'))
      this.remaining = length
      this.unsettled += length + this.header.length
      if (this.frames.push(length + this.header.length) > 1024 || this.unsettled > 32 * 1024 * 1024)
        return done(new Error('LSP backlog overflow'))
      this.header = ''
    }
    done(null, chunk)
  }
  override _flush(done: TransformCallback) {
    done(this.remaining || this.header ? new Error('Incomplete LSP frame') : null)
  }
}
