import { readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'

import { isScriptEntry } from './script-entry.mjs'

export const MAX_PRODUCTION_FILE_LINES = 2500

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'release',
  'coverage',
  'generated',
  'drizzle',
])

const TEST_FILE_PATTERN = /\.(?:test|spec|test-support)\.(?:ts|tsx)$/u
const SOURCE_FILE_PATTERN = /\.(?:ts|tsx)$/u

function walkProductionSourceFiles(rootDir, currentDir, out) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      walkProductionSourceFiles(rootDir, resolve(currentDir, entry.name), out)
      continue
    }
    if (!entry.isFile()) continue
    if (!SOURCE_FILE_PATTERN.test(entry.name) || TEST_FILE_PATTERN.test(entry.name)) continue
    const fullPath = resolve(currentDir, entry.name)
    out.push(relative(rootDir, fullPath).replaceAll('\\', '/'))
  }
}

export function countLines(text) {
  if (!text) return 0
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return text.endsWith('\n') ? count : count + 1
}

export function checkArchitectureBudgets(rootDir = resolve(import.meta.dirname, '..')) {
  const files = []
  for (const top of ['apps', 'packages']) {
    walkProductionSourceFiles(rootDir, resolve(rootDir, top), files)
  }
  const problems = []
  for (const relPath of files.toSorted((left, right) => left.localeCompare(right))) {
    const lineCount = countLines(readFileSync(resolve(rootDir, relPath), 'utf8'))
    if (lineCount > MAX_PRODUCTION_FILE_LINES) {
      problems.push(
        `${relPath}: ${lineCount} lines exceeds MAX_PRODUCTION_FILE_LINES (${MAX_PRODUCTION_FILE_LINES})`,
      )
    }
  }

  return { checkedFiles: files.length, problems }
}

if (isScriptEntry(import.meta.url)) {
  const { checkedFiles, problems } = checkArchitectureBudgets()
  for (const problem of problems) console.error(problem)
  if (problems.length === 0) {
    console.log(`Architecture budgets passed for ${checkedFiles} production source files.`)
    process.exitCode = 0
  } else {
    process.exitCode = 1
  }
}
