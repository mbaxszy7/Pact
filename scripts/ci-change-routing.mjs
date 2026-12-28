import { execFile } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { isScriptEntry } from './script-entry.mjs'

const DOCS_ONLY_PATTERN =
  /^(?:docs\/.+\.md|README\.md|CONTRIBUTING\.md|CHANGELOG\.md|LICENSE|AGENTS\.md|apps\/desktop\/(?:PRODUCT|DESIGN)\.md)$/u

const WINDOWS_NATIVE_PATTERN =
  /^(?:\.github\/|scripts\/|package\.json$|pnpm-lock\.yaml$|packages\/(?:contracts|shared|agent-runtime|agent-adapters|persistence|remote-relay|remote-client)\/|apps\/desktop\/src\/(?:main|utility|preload)\/|apps\/desktop\/(?:package\.json|electron\.vite\.config\.ts|build\/)|tests\/native\/|vitest\.native)/u

const SHA_PATTERN = /^[a-f0-9]{40}$/u

/** Conservative PR path routing: empty, invalid, or unknown inputs always fail closed to full validation. */
export function classifyChangedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { docsOnly: false, runWinNative: true }
  }
  const normalized = []
  for (const raw of files) {
    if (typeof raw !== 'string') return { docsOnly: false, runWinNative: true }
    const path = raw.trim().replaceAll('\\', '/')
    if (!path || path.includes('\0') || path.includes('..') || path.startsWith('/')) {
      return { docsOnly: false, runWinNative: true }
    }
    normalized.push(path)
  }
  const docsOnly = normalized.every((path) => DOCS_ONLY_PATTERN.test(path))
  const runWinNative = !docsOnly && normalized.some((path) => WINDOWS_NATIVE_PATTERN.test(path))
  return { docsOnly, runWinNative }
}

function readChangedFiles(baseSha, headSha, cwd) {
  return new Promise((done, reject) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', 'diff', '--name-only', `${baseSha}...${headSha}`],
      { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024, shell: false },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        done(
          stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean),
        )
      },
    )
  })
}

export async function main(argv = process.argv.slice(2), source = process.env) {
  let baseSha
  let headSha
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--base') baseSha = argv[i + 1]
    else if (argv[i] === '--head') headSha = argv[i + 1]
    else throw new Error('Expected --base <sha> --head <sha>')
  }
  let result = { docsOnly: false, runWinNative: true }
  if (
    typeof baseSha === 'string' &&
    typeof headSha === 'string' &&
    SHA_PATTERN.test(baseSha) &&
    SHA_PATTERN.test(headSha)
  ) {
    try {
      const files = await readChangedFiles(
        baseSha,
        headSha,
        source.PACT_CI_WORKSPACE ?? resolve(import.meta.dirname, '..'),
      )
      result = classifyChangedFiles(files)
    } catch {
      result = { docsOnly: false, runWinNative: true }
    }
  }
  if (source.GITHUB_OUTPUT) {
    await appendFile(
      source.GITHUB_OUTPUT,
      `docs_only=${String(result.docsOnly)}\nrun_win_native=${String(result.runWinNative)}\n`,
    )
  }
  console.log(JSON.stringify(result))
  return result
}

if (isScriptEntry(import.meta.url)) {
  main().catch(() => {
    console.error('PR change routing failed.')
    process.exitCode = 1
  })
}
