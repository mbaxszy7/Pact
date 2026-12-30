import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, lstat, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeMachoPreSignatureSha256 } from './agy-sqlite-file-resource.mjs'

const require = createRequire(import.meta.url)
const out = resolve(dirname(fileURLToPath(import.meta.url)), '../out')
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
function installed(parent, name, version) {
  const file = createRequire(require.resolve(parent)).resolve(name + '/package.json')
  if (require(file).version !== version)
    throw new Error('Unexpected code intelligence package version')
  return dirname(file)
}
async function binary(file, platform, arch) {
  const bytes = await readFile(file)
  const sha256 = digest(bytes)
  if (platform === 'darwin') {
    const machoPreSignatureSha256 = computeMachoPreSignatureSha256(bytes, arch)
    if (!machoPreSignatureSha256) throw new Error('Invalid code intelligence Mach-O')
    return { sha256, machoPreSignatureSha256 }
  }
  if (bytes.length < 64) throw new Error('Truncated PE header')
  const offset = bytes.readUInt32LE(60)
  if (offset + 26 > bytes.length) throw new Error('Truncated PE header')
  if (
    bytes.readUInt16LE(0) !== 0x5a4d ||
    bytes.readUInt32LE(offset) !== 0x4550 ||
    bytes.readUInt16LE(offset + 4) !== (arch === 'arm64' ? 0xaa64 : 0x8664) ||
    (bytes.readUInt16LE(offset + 22) & 0x2002) !== 2 ||
    bytes.readUInt16LE(offset + 24) !== 0x20b
  )
    throw new Error('Invalid code intelligence PE32+ executable')
  return { sha256 }
}

export async function prepareCodeIntelligenceResources(arch, platform) {
  if (!['darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch))
    throw new Error('Unsupported code intelligence target')
  const suffix = platform === 'win32' ? '.exe' : ''
  const lib = join(
    installed('typescript/package.json', `@typescript/typescript-${platform}-${arch}`, '7.0.2'),
    'lib',
  )
  const bin = join(
    installed('@vscode/ripgrep', `@vscode/ripgrep-${platform}-${arch}`, '1.18.0'),
    'bin',
  )
  const root = join(out, 'native/code-intelligence')
  const files = (await readdir(lib)).filter((f) => f.endsWith('.d.ts')).toSorted()
  if (!files.includes('lib.d.ts')) throw new Error('Missing TypeScript libraries')
  const tsc = 'tsc' + suffix,
    rg = 'rg' + suffix
  const manifest = {
    platform,
    arch,
    typescript: '7.0.2',
    ripgrep: '1.18.0',
    tsc: await binary(join(lib, tsc), platform, arch),
    rg: await binary(join(bin, rg), platform, arch),
    declarations: {},
  }
  await rm(root, { recursive: true, force: true })
  await mkdir(join(root, 'typescript/lib'), { recursive: true })
  await mkdir(join(root, 'ripgrep'))
  await copyFile(join(lib, tsc), join(root, 'typescript/lib', tsc))
  await copyFile(join(bin, rg), join(root, 'ripgrep', rg))
  for (const file of files) {
    // oxlint-disable-next-line no-await-in-loop -- Hold one declaration buffer at a time.
    const bytes = await readFile(join(lib, file))
    manifest.declarations[file] = digest(bytes)
    // oxlint-disable-next-line no-await-in-loop -- Finish copying these exact bytes before reading the next library.
    await writeFile(join(root, 'typescript/lib', file), bytes)
  }
  const json = JSON.stringify(manifest)
  await writeFile(join(root, 'manifest.json'), json)
  // This separate pin is included in the integrity-protected app.asar.
  await writeFile(join(out, 'code-intelligence.sha256'), digest(json))
  return manifest
}

export async function inspectCodeIntelligenceResources(
  nativeDir,
  platform,
  arch,
  { postSign = false } = {},
) {
  const root = join(nativeDir, 'code-intelligence')
  const json = await readFile(join(root, 'manifest.json'))
  if (digest(json) !== (await readFile(join(out, 'code-intelligence.sha256'), 'utf8')))
    throw new Error('Code intelligence manifest mismatch')
  const manifest = JSON.parse(json)
  if (
    manifest.platform !== platform ||
    manifest.arch !== arch ||
    manifest.typescript !== '7.0.2' ||
    manifest.ripgrep !== '1.18.0'
  )
    throw new Error('Code intelligence target mismatch')
  const suffix = platform === 'win32' ? '.exe' : ''
  const files = new Map([
    ['manifest.json', null],
    ['typescript/lib/tsc' + suffix, 'tsc'],
    ['ripgrep/rg' + suffix, 'rg'],
  ])
  for (const file of Object.keys(manifest.declarations)) files.set('typescript/lib/' + file, 'lib')
  const directories = new Set(['typescript', 'typescript/lib', 'ripgrep'])
  for (const entry of await readdir(root, { recursive: true })) {
    const name = entry.replaceAll('\\', '/')
    const file = join(root, entry)
    // oxlint-disable-next-line no-await-in-loop -- Validate each resource type before opening it.
    const stat = await lstat(file)
    if (stat.isDirectory() && directories.has(name)) continue
    if (!stat.isFile() || !files.has(name)) throw new Error('Unexpected code intelligence resource')
    const key = files.get(name)
    files.delete(name)
    if (key === 'lib') {
      if (
        // oxlint-disable-next-line no-await-in-loop -- Verify one library buffer at a time.
        digest(await readFile(file)) !== manifest.declarations[name.slice('typescript/lib/'.length)]
      )
        throw new Error('TypeScript library mismatch')
    } else if (key) {
      // oxlint-disable-next-line no-await-in-loop -- Do not retain both executable buffers during inspection.
      const actual = await binary(file, platform, arch)
      const field = postSign && platform === 'darwin' ? 'machoPreSignatureSha256' : 'sha256'
      if (actual[field] !== manifest[key][field])
        throw new Error('Code intelligence executable mismatch')
    }
  }
  if (files.size) throw new Error('Missing code intelligence files')
  return manifest
}
