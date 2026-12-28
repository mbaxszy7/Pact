#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import { resolveWebServerConfig } from './config.js'
import { hashWebPassword, MAX_PASSWORD_UTF8_BYTES } from './password.js'
import { createPactWebServer } from './web-server.js'

async function readPassword(prompt: boolean): Promise<string> {
  const { stdin, stderr } = process
  const raw = stdin.isRaw
  if (prompt) {
    stdin.setRawMode(true)
    stderr.write('Password: ')
  }
  stdin.setEncoding('utf8')
  let password = ''
  try {
    for await (const chunk of stdin.iterator({ destroyOnReturn: false })) {
      if (typeof chunk !== 'string') throw new Error('Invalid password input.')
      for (const char of chunk) {
        if (char === '\n' || char === '\r') return password
        if (prompt && (char === '\x03' || char === '\x04'))
          throw new Error('Password entry cancelled.')
        if (prompt && (char === '\x7f' || char === '\b')) {
          if (password) {
            password = Array.from(password).slice(0, -1).join('')
            stderr.write('\b \b')
          }
          continue
        }
        password += char
        if (Buffer.byteLength(password) > MAX_PASSWORD_UTF8_BYTES)
          throw new Error('Password exceeds 256 UTF-8 bytes.')
        if (prompt) stderr.write('*')
      }
    }
    return password
  } finally {
    if (prompt) {
      stdin.setRawMode(raw)
      stderr.write('\n')
    }
    stdin.pause()
  }
}

async function main(args: string[]): Promise<void> {
  if (
    args[0] === 'hash-password' &&
    (args.length === 1 || (args.length === 2 && args[1] === '--password-stdin'))
  ) {
    try {
      const password = await readPassword(process.stdin.isTTY && args.length === 1)
      process.stdout.write((await hashWebPassword(password)) + '\n')
    } catch {
      process.stderr.write('Failed to hash password. Supply 1 to 256 UTF-8 bytes.\n')
      process.exitCode = 1
    }
    return
  }
  if (args.length > 0 && (args.length !== 1 || args[0] !== 'start')) {
    process.stderr.write('Usage: pact-web start | pact-web hash-password [--password-stdin]\n')
    process.exitCode = 2
    return
  }
  let config
  try {
    config = resolveWebServerConfig(process.env)
  } catch (error) {
    process.stderr.write(
      (error instanceof Error ? error.message : 'Invalid Pact Web configuration.') + '\n',
    )
    process.exitCode = 1
    return
  }
  const server = await createPactWebServer(config)
  process.stdout.write(`Pact Web listening on ${server.url} (auth: ${config.authMode})\n`)
  const shutdown = () => {
    void server.close().catch(() => {
      process.exitCode = 1
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

function isDirectExecution(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  void main(process.argv.slice(2)).catch(() => {
    process.stderr.write('Pact Web failed to start. Check the listening address and port.\n')
    process.exitCode = 1
  })
}
