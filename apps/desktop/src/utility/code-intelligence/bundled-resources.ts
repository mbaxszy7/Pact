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
}

type Tool = 'tsc' | 'rg'
const verified = new Map<Tool, { root: string | undefined; task: ReturnType<typeof load> }>()
export function resolveBundledResources(tool: Tool) {
  const root =
    typeof __dirname === 'string' && __dirname.includes('.asar')
      ? join(process.resourcesPath, 'native/code-intelligence')
      : undefined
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
    dir = join(root, tool === 'tsc' ? 'typescript/lib' : 'ripgrep')
  } else {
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
