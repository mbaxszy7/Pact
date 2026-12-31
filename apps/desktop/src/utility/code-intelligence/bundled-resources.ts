import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { computeMachoPreSignatureSha256 } from '../macho-pre-signature'
import { verifiedBytes as bytes } from './workspace-scope'

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
interface Manifest {
  platform: string
  arch: string
  typescript: string
  ripgrep: string
  tsc: { sha256: string; machoPreSignatureSha256?: string }
  rg: { sha256: string; machoPreSignatureSha256?: string }
  declarations: Record<string, string>
  legacy: Record<string, string>
}

type Tool = 'tsc' | 'ts-legacy' | 'rg'
interface Resources {
  executablePath: string
  sha256: string
  declarations: Map<string, string>
  tsserverPath?: string
  preloadPath?: string
}

export class MissingDevelopmentDependency extends Error {}

async function legacyResources(
  root?: string,
  manifest?: Manifest,
): Promise<Resources & { tsserverPath: string; preloadPath: string }> {
  const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
  async function directory(name: string, subdir: string) {
    if (root) return realpath(join(root, subdir))
    try {
      return await realpath(dirname(req.resolve(name + '/package.json')))
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'MODULE_NOT_FOUND' || error.code === 'ENOENT')
      )
        throw new MissingDevelopmentDependency(name)
      throw error
    }
  }
  const preloadPath = await realpath(
    root
      ? join(root, 'disable-ts-plugins.cjs')
      : req.resolve('../../../build/disable-ts-plugins.cjs'),
  )
  const preloadHash = sha(await bytes(preloadPath, 4096))
  if (
    preloadHash !== 'ad503906cf58239d8b995cd6d090f7eb676b148a83965409b8fc61fcf869b255' ||
    (manifest && manifest.legacy['disable-ts-plugins.cjs'] !== preloadHash)
  )
    throw new Error('Invalid TypeScript plugin guard')
  const server = await directory('typescript-language-server', 'server')
  const sdk = await directory('typescript-legacy', 'typescript')
  const executablePath = join(server, root ? 'cli.mjs' : 'lib/cli.mjs')
  const lib = join(sdk, 'lib')
  const libs = (await readdir(lib)).filter((name) => /^lib.*\.d\.ts$/u.test(name)).toSorted()
  if (!libs.includes('lib.d.ts') || libs.length > 256) throw new Error('Invalid legacy libraries')
  const declarations = new Map<string, string>()
  const hashes: Record<string, string> = {}
  async function check(name: string, file: string) {
    const hash = sha(await bytes(file, 16 * 1024 * 1024))
    if (manifest && manifest.legacy[name] !== hash) throw new Error('Invalid legacy resource')
    hashes[name] = hash
    if (name.endsWith('.d.ts'))
      declarations.set(process.platform === 'win32' ? file.toLowerCase() : file, hash)
  }
  await check('server/cli.mjs', executablePath)
  await check('server/package.json', join(server, 'package.json'))
  if (root) {
    const parentHash = sha(await bytes(join(root, 'package.json'), 65536))
    if (
      parentHash !== hashes['server/package.json'] ||
      parentHash !== manifest?.legacy['package.json']
    )
      throw new Error('Invalid language server metadata')
  }
  await check('typescript/package.json', join(sdk, 'package.json'))
  for (const name of ['tsserver.js', '_tsserver.js', 'typescript.js', 'watchGuard.js', ...libs]) {
    // oxlint-disable-next-line no-await-in-loop -- Bound peak memory to one SDK file.
    await check('typescript/lib/' + name, join(lib, name))
  }
  // The same ordered file hashes pin the two npm releases in development, without an ASAR.
  const sha256 = sha(Buffer.from(JSON.stringify(hashes)))
  if (sha256 !== 'd3da1b7cf208e37db8e74bc5bd29763df8517bf08d1bdbc96fd5bb3e2d4af9e5')
    throw new Error('Unexpected typescript-language-server 4.4.1 or TypeScript 5.9.3 content')
  return {
    executablePath,
    preloadPath,
    tsserverPath: join(lib, 'tsserver.js'),
    sha256,
    declarations,
  }
}

const verified = new Map<Tool, { root: string | undefined; task: ReturnType<typeof load> }>()
export function resolveBundledResources(
  tool: 'ts-legacy',
  recheck?: boolean,
): Promise<Resources & { tsserverPath: string; preloadPath: string }>
export function resolveBundledResources(tool: Tool, recheck?: boolean): Promise<Resources>
export function resolveBundledResources(tool: Tool, recheck = false): Promise<Resources> {
  const root =
    typeof __dirname === 'string' && __dirname.includes('.asar')
      ? join(process.resourcesPath, 'native/code-intelligence')
      : undefined
  if (recheck) return load(tool, root)
  const existing = verified.get(tool)
  if (existing && existing.root === root) return existing.task
  const task = load(tool, root)
  verified.set(tool, { root, task })
  void task.catch(() => {
    if (verified.get(tool)?.task === task) verified.delete(tool)
  })
  return task
}
async function load(tool: Tool, packagedRoot: string | undefined) {
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const target = process.platform + '-' + process.arch
  const declarations = new Map<string, string>()

  let manifest: Manifest | undefined
  let dir: string
  if (packagedRoot) {
    const root = await realpath(packagedRoot)
    const raw = await bytes(join(root, 'manifest.json'), 65536)
    if (
      sha(raw) !==
      (await readFile(join(process.resourcesPath, 'app.asar/out/code-intelligence.sha256'), 'utf8'))
    )
      throw new Error('Invalid bundled manifest')
    const pinned: Manifest = JSON.parse(raw.toString('utf8'))
    manifest = pinned
    if (
      manifest.platform !== process.platform ||
      manifest.arch !== process.arch ||
      manifest.typescript !== '7.0.2' ||
      manifest.ripgrep !== '1.18.0'
    )
      throw new Error('Invalid bundled target')
    if (tool === 'ts-legacy') return legacyResources(join(root, 'typescript-legacy'), manifest)
    dir = join(root, tool === 'tsc' ? 'typescript/lib' : 'ripgrep')
  } else {
    if (tool === 'ts-legacy') return legacyResources()
    const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
    const parent = tool === 'tsc' ? 'typescript/package.json' : '@vscode/ripgrep'
    const name = (tool === 'tsc' ? '@typescript/typescript-' : '@vscode/ripgrep-') + target
    const pkg = createRequire(req.resolve(parent)).resolve(name + '/package.json')
    if (req(pkg).version !== (tool === 'tsc' ? '7.0.2' : '1.18.0'))
      throw new Error('Unexpected tool version')
    dir = join(dirname(pkg), tool === 'tsc' ? 'lib' : 'bin')
  }
  dir = await realpath(dir)
  const executablePath = join(dir, tool + suffix)
  const data = await bytes(executablePath, 256 * 1024 * 1024)
  const sha256 = sha(data)
  if (
    manifest &&
    sha256 !== manifest[tool].sha256 &&
    !(
      process.platform === 'darwin' &&
      manifest[tool].machoPreSignatureSha256 &&
      computeMachoPreSignatureSha256(data, process.arch) === manifest[tool].machoPreSignatureSha256
    )
  )
    throw new Error('Invalid bundled executable')
  if (tool === 'tsc') {
    const libs = (await readdir(dir)).filter((f) => f.endsWith('.d.ts'))
    if (
      !libs.includes('lib.d.ts') ||
      libs.length > 256 ||
      (manifest && libs.length !== Object.keys(manifest.declarations).length)
    )
      throw new Error('Invalid TypeScript libraries')
    for (const name of libs) {
      const file = join(dir, name)
      // oxlint-disable-next-line no-await-in-loop -- Hash one library at a time to bound peak memory.
      const hash = sha(await bytes(file, 4194304))
      if (manifest && manifest.declarations[name] !== hash) throw new Error('Invalid declaration')
      declarations.set(process.platform === 'win32' ? file.toLowerCase() : file, hash)
    }
  }
  return { executablePath, sha256, declarations }
}
