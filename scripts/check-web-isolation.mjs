import { readdir, readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const WEB_DIR = join(ROOT, 'apps', 'web')
const FORBIDDEN_PACKAGES = [
  'vscode-languageserver-protocol',
  'vscode-jsonrpc',
  '@vscode/ripgrep',
  'electron',
  'better-sqlite3',
  'node-pty',
  'drizzle-orm',
  'sharp',
  '@pact/persistence',
  '@pact/agent-runtime',
]

const FORBIDDEN_IMPORT_RE = new RegExp(
  String.raw`(?:from\s+['"]|import\s*\(\s*['"]|require\s*\(\s*['"])(?:${FORBIDDEN_PACKAGES.map((pkg) => pkg.replaceAll('/', '\\/')).join('|')})(?:\/[^'"]*)?['"]`,
  'u',
)

async function walkFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) return walkFiles(full)
      if (entry.isFile()) return [full]
      return []
    }),
  )
  return nested.flat()
}

const problems = []

// 1. Package manifest isolation check
const pkgJson = JSON.parse(await readFile(join(WEB_DIR, 'package.json'), 'utf8'))
for (const section of [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]) {
  const deps = pkgJson[section] ?? {}
  for (const forbidden of FORBIDDEN_PACKAGES) {
    if (Object.hasOwn(deps, forbidden)) {
      problems.push(`apps/web/package.json ${section} must not include ${forbidden}`)
    }
  }
}

// 2. Source isolation check
const srcFiles = await walkFiles(join(WEB_DIR, 'src'))
await Promise.all(
  srcFiles
    .filter((file) => /\.(?:ts|tsx|js|mjs|cjs)$/u.test(file))
    .map(async (file) => {
      const text = await readFile(file, 'utf8')
      const match = FORBIDDEN_IMPORT_RE.exec(text)
      if (match) {
        problems.push(`${relative(ROOT, file)} contains forbidden import: ${match[0]}`)
      }
    }),
)

// 3. Built artifact isolation check (server + client)
const distDir = join(WEB_DIR, 'dist')
let distFiles
try {
  distFiles = await walkFiles(distDir)
} catch {
  problems.push('apps/web/dist is missing; run pnpm --filter @pact/web build first.')
  distFiles = []
}

let hasClientIndex = false
let hasServerCli = false
await Promise.all(
  distFiles.map(async (file) => {
    const rel = relative(ROOT, file).replaceAll('\\', '/')
    if (rel === 'apps/web/dist/client/index.html') hasClientIndex = true
    if (rel === 'apps/web/dist/server/cli.js') hasServerCli = true
    if (file.endsWith('.node')) {
      problems.push(`${rel}: native addon (.node) must not be bundled in @pact/web`)
    }
    if (/\.(?:js|mjs|cjs)$/u.test(file)) {
      const text = await readFile(file, 'utf8')
      const match = FORBIDDEN_IMPORT_RE.exec(text)
      if (match) {
        problems.push(`${rel}: built artifact references forbidden module: ${match[0]}`)
      }
    }
  }),
)

if (!hasClientIndex) problems.push('apps/web/dist/client/index.html is missing.')
if (!hasServerCli) problems.push('apps/web/dist/server/cli.js is missing.')

if (problems.length > 0) {
  for (const problem of problems) {
    process.stderr.write(`web-isolation: ${problem}\n`)
  }
  process.exit(1)
}

process.stdout.write(
  `Web isolation gate passed (${srcFiles.length} source files, ${distFiles.length} dist artifacts, 0 forbidden modules or native addons).\n`,
)
