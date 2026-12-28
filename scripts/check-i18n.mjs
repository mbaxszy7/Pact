import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { countLines, MAX_PRODUCTION_FILE_LINES } from './check-architecture-budgets.mjs'
import { isScriptEntry } from './script-entry.mjs'

const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_]*)\}/gu
const ALLOWED_PLURAL_KEYS = new Set(['zero', 'one', 'two', 'few', 'many', 'other'])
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

function extractPlaceholders(template) {
  const names = new Set()
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) names.add(match[1])
  }
  return names
}

function isPluralObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function collectPlaceholdersFromEntry(entry) {
  if (typeof entry === 'string') return extractPlaceholders(entry)
  const names = new Set()
  for (const value of Object.values(entry)) {
    if (typeof value === 'string') {
      for (const name of extractPlaceholders(value)) names.add(name)
    }
  }
  return names
}

async function loadCatalogObject(filePath) {
  const mod = await import(`${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`)
  const exportedObjects = Object.entries(mod).filter(
    ([, value]) => typeof value === 'object' && value !== null && !Array.isArray(value),
  )
  if (exportedObjects.length !== 1) {
    throw new Error(
      `Expected exactly one exported catalog object in ${filePath}, found ${exportedObjects.length}.`,
    )
  }
  return exportedObjects[0][1]
}

function walkSourceFiles(currentDir, out) {
  if (!existsSync(currentDir)) return
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      walkSourceFiles(join(currentDir, entry.name), out)
      continue
    }
    if (!entry.isFile()) continue
    if (!SOURCE_FILE_PATTERN.test(entry.name) || TEST_FILE_PATTERN.test(entry.name)) continue
    out.push(join(currentDir, entry.name))
  }
}

export function findUnusedCatalogKeys(catalogKeys, rootDir = resolve(import.meta.dirname, '..')) {
  const files = []
  for (const target of [
    join(rootDir, 'apps', 'desktop', 'src'),
    join(rootDir, 'apps', 'web', 'src'),
    join(rootDir, 'packages', 'renderer', 'src'),
    join(rootDir, 'packages', 'contracts', 'src'),
  ]) {
    walkSourceFiles(target, files)
  }

  const remaining = new Set(catalogKeys)
  for (const filePath of files) {
    if (remaining.size === 0) break
    const content = readFileSync(filePath, 'utf8')
    for (const key of Array.from(remaining)) {
      if (
        content.includes(`'${key}'`) ||
        content.includes(`"${key}"`) ||
        content.includes(`\`${key}\``)
      ) {
        remaining.delete(key)
      }
    }
  }
  return [...remaining].toSorted((left, right) => left.localeCompare(right))
}

export async function checkI18nCatalogs(
  rootDir = resolve(import.meta.dirname, '..'),
  options = { checkUnused: false },
) {
  const catalogsRoot = join(rootDir, 'packages', 'i18n', 'src', 'catalogs')
  const problems = []

  if (!existsSync(catalogsRoot)) {
    return {
      locales: [],
      canonicalKeys: 0,
      unusedKeys: [],
      problems: [`Missing catalogs directory at ${relative(rootDir, catalogsRoot)}`],
    }
  }

  const localeDirs = readdirSync(catalogsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right))

  if (!localeDirs.includes('en')) {
    return {
      locales: localeDirs,
      canonicalKeys: 0,
      unusedKeys: [],
      problems: ['Canonical "en" catalog directory is missing.'],
    }
  }

  const readLocaleNamespaces = (locale) =>
    readdirSync(join(catalogsRoot, locale), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && entry.name.endsWith('.ts') && !TEST_FILE_PATTERN.test(entry.name),
      )
      .map((entry) => entry.name)
      .toSorted((left, right) => left.localeCompare(right))

  const canonicalFiles = readLocaleNamespaces('en')
  if (canonicalFiles.length === 0) {
    problems.push('Canonical "en" catalog directory contains no namespace files.')
  }

  const loadedLocales = new Map()

  for (const locale of localeDirs) {
    const files = readLocaleNamespaces(locale)
    if (locale !== 'en') {
      const canonicalSet = new Set(canonicalFiles)
      const localeSet = new Set(files)
      for (const file of canonicalFiles) {
        if (!localeSet.has(file)) {
          problems.push(`Locale "${locale}" is missing catalog namespace file "${file}".`)
        }
      }
      for (const file of files) {
        if (!canonicalSet.has(file)) {
          problems.push(`Locale "${locale}" has unexpected extra namespace file "${file}".`)
        }
      }
    }

    const localeMap = new Map()
    for (const file of files) {
      const fullPath = join(catalogsRoot, locale, file)
      const relPath = relative(rootDir, fullPath).replaceAll('\\', '/')
      const lineCount = countLines(readFileSync(fullPath, 'utf8'))
      if (lineCount > MAX_PRODUCTION_FILE_LINES) {
        problems.push(
          `${relPath}: ${lineCount} lines exceeds MAX_PRODUCTION_FILE_LINES (${MAX_PRODUCTION_FILE_LINES}).`,
        )
      }
      let obj
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded catalog files load sequentially for deterministic diagnostics.
        obj = await loadCatalogObject(fullPath)
      } catch (error) {
        problems.push(`${relPath}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      for (const [key, value] of Object.entries(obj)) {
        if (localeMap.has(key)) {
          problems.push(`${relPath}: duplicate key "${key}" in locale "${locale}".`)
          continue
        }
        localeMap.set(key, { file: relPath, value })
        if (typeof value === 'string') {
          if (value.trim().length === 0) {
            problems.push(`${relPath}: key "${key}" must not be empty.`)
          }
        } else if (isPluralObject(value)) {
          const pluralKeys = Object.keys(value)
          if (typeof value.other !== 'string' || value.other.trim().length === 0) {
            problems.push(`${relPath}: plural key "${key}" must define a non-empty "other" form.`)
          }
          for (const pluralForm of pluralKeys) {
            if (!ALLOWED_PLURAL_KEYS.has(pluralForm)) {
              problems.push(
                `${relPath}: plural key "${key}" has invalid CLDR form "${pluralForm}".`,
              )
              continue
            }
            const formText = value[pluralForm]
            if (typeof formText !== 'string' || formText.trim().length === 0) {
              problems.push(
                `${relPath}: plural key "${key}.${pluralForm}" must be a non-empty string.`,
              )
            }
          }
        } else {
          problems.push(`${relPath}: key "${key}" has unsupported value type.`)
        }
      }
    }
    loadedLocales.set(locale, localeMap)
  }

  const enMap = loadedLocales.get('en') ?? new Map()
  for (const locale of localeDirs) {
    if (locale === 'en') continue
    const targetMap = loadedLocales.get(locale) ?? new Map()

    for (const [key, enEntry] of enMap) {
      const targetEntry = targetMap.get(key)
      if (!targetEntry) {
        problems.push(`Locale "${locale}" is missing key "${key}" (defined in ${enEntry.file}).`)
        continue
      }
      if (isPluralObject(enEntry.value) !== isPluralObject(targetEntry.value)) {
        problems.push(
          `${targetEntry.file}: key "${key}" shape mismatch (expected ${isPluralObject(enEntry.value) ? 'plural object' : 'string'}).`,
        )
        continue
      }
      const enPlaceholders = [...collectPlaceholdersFromEntry(enEntry.value)].toSorted((a, b) =>
        a.localeCompare(b),
      )
      const targetPlaceholders = [...collectPlaceholdersFromEntry(targetEntry.value)].toSorted(
        (a, b) => a.localeCompare(b),
      )
      if (
        enPlaceholders.length !== targetPlaceholders.length ||
        enPlaceholders.some((name, index) => name !== targetPlaceholders[index])
      ) {
        problems.push(
          `${targetEntry.file}: key "${key}" placeholder mismatch (en: [${enPlaceholders.join(', ')}], ${locale}: [${targetPlaceholders.join(', ')}]).`,
        )
      }
    }

    for (const [key, targetEntry] of targetMap) {
      if (!enMap.has(key)) {
        problems.push(
          `${targetEntry.file}: extra key "${key}" not present in canonical "en" catalog.`,
        )
      }
    }
  }

  const unusedKeys = options.checkUnused ? findUnusedCatalogKeys([...enMap.keys()], rootDir) : []
  if (options.checkUnused) {
    for (const key of unusedKeys) {
      problems.push(`Unused catalog key "${key}" is not referenced in production source files.`)
    }
  }

  return {
    locales: localeDirs,
    canonicalKeys: enMap.size,
    unusedKeys,
    problems,
  }
}

if (isScriptEntry(import.meta.url)) {
  const args = process.argv.slice(2)
  const checkUnused = args.includes('--check-unused')
  const unknownArgs = args.filter((arg) => arg !== '--check-unused')
  if (unknownArgs.length > 0) {
    console.error(`Unsupported arguments: ${unknownArgs.join(', ')}`)
    process.exitCode = 1
  } else {
    const result = await checkI18nCatalogs(undefined, { checkUnused })
    for (const problem of result.problems) console.error(problem)
    if (result.problems.length === 0) {
      console.log(
        `i18n catalogs passed for ${result.locales.join(', ')} (${result.canonicalKeys} canonical keys${checkUnused ? ', 0 unused keys' : ''}).`,
      )
      process.exitCode = 0
    } else {
      process.exitCode = 1
    }
  }
}
