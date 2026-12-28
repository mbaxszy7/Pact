import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'

export const MAX_PASSWORD_UTF8_BYTES = 256
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const SALT_BYTES = 16
const KEY_BYTES = 32
const DUMMY_PASSWORD = Buffer.alloc(32)

type ScryptFn = (
  password: Buffer,
  salt: Buffer,
  keyLength: number,
  options: ScryptOptions,
  callback: (error: Error | null, key: Buffer) => void,
) => void

function validLength(password: string): boolean {
  return (
    password.length > 0 &&
    password.length <= MAX_PASSWORD_UTF8_BYTES &&
    Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_UTF8_BYTES
  )
}

function deriveKey(password: Buffer, salt: Buffer, run: ScryptFn): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    run(password, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashWebPassword(password: string): Promise<string> {
  if (!validLength(password)) throw new Error('Password must contain 1 to 256 UTF-8 bytes.')
  const salt = randomBytes(SALT_BYTES)
  const key = await deriveKey(Buffer.from(password), salt, scrypt)
  return ['scrypt', '32768', '8', '3', salt.toString('base64url'), key.toString('base64url')].join(
    '$',
  )
}

export function parseScryptPasswordHash(encoded: string): { salt: Buffer; key: Buffer } {
  const match = /^scrypt\$32768\$8\$3\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/u.exec(encoded)
  if (match) {
    const salt = Buffer.from(match[1]!, 'base64url')
    const key = Buffer.from(match[2]!, 'base64url')
    if (
      salt.length === SALT_BYTES &&
      key.length === KEY_BYTES &&
      salt.toString('base64url') === match[1] &&
      key.toString('base64url') === match[2]
    ) {
      return { salt, key }
    }
  }
  throw new Error('Invalid PACT_WEB_PASSWORD_HASH. Use pact-web hash-password.')
}

export type PasswordVerification = { readonly outcome: 'valid' | 'invalid' | 'busy' | 'timeout' }
export interface PasswordVerifier {
  verify(password: string): Promise<PasswordVerification>
}

export function createPasswordVerifier(
  expectedHash: string,
  options: {
    readonly maxConcurrency?: number
    readonly queueLimit?: number
    readonly deadlineMs?: number
    readonly scryptFn?: ScryptFn
  } = {},
): PasswordVerifier {
  const { salt, key } = parseScryptPasswordHash(expectedHash)
  const { maxConcurrency = 2, queueLimit = 8, deadlineMs = 5000, scryptFn = scrypt } = options
  if (
    !Number.isSafeInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    !Number.isSafeInteger(queueLimit) ||
    queueLimit < 0 ||
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > 2_147_483_647
  ) {
    throw new Error('Invalid password verifier limits.')
  }
  let active = 0
  const queue: Array<() => void> = []

  return {
    verify(password) {
      if (active >= maxConcurrency && queue.length >= queueLimit) {
        return Promise.resolve({ outcome: 'busy' })
      }
      const deadline = performance.now() + deadlineMs
      const valid = validLength(password)
      const input = valid ? Buffer.from(password) : DUMMY_PASSWORD
      return new Promise<PasswordVerification>((resolve) => {
        const finish = (outcome: PasswordVerification['outcome']) => {
          clearTimeout(timer)
          resolve({ outcome: performance.now() >= deadline ? 'timeout' : outcome })
        }
        const run = async () => {
          active++
          try {
            if (performance.now() >= deadline) return finish('timeout')
            const actual = await deriveKey(input, salt, scryptFn)
            const matches = timingSafeEqual(actual, key)
            finish(matches && valid ? 'valid' : 'invalid')
          } catch {
            finish('busy')
          } finally {
            // Only physical completion can release the memory reservation.
            active--
            queue.shift()?.()
          }
        }
        const start = () => {
          void run()
        }
        const timer = setTimeout(() => {
          const index = queue.indexOf(start)
          if (index !== -1) queue.splice(index, 1)
          finish('timeout')
        }, deadlineMs)
        if (active < maxConcurrency) start()
        else queue.push(start)
      })
    },
  }
}
