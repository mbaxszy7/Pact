import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import { isScriptEntry } from './script-entry.mjs'

const selectedWorkspace = process.env.PACT_CI_WORKSPACE
if (selectedWorkspace !== undefined && !isAbsolute(selectedWorkspace))
  throw new Error('Publication workspace must be an explicit absolute path.')
const root = selectedWorkspace ?? resolve(import.meta.dirname, '..')
export const publicationLimits = {
  paths: 4096,
  pathBytes: 1024 * 1024,
  singlePathBytes: 1024,
  documentBytes: 128 * 1024,
  totalDocumentBytes: 512 * 1024,
  problems: 128,
  problemBytes: 64 * 1024,
}

const textBytes = 4 * 1024 * 1024
const chunkBytes = 64 * 1024
const overlapBytes = 256
const batchBytes = 16 * 1024 * 1024
const binaryExtension =
  /\.(?:png|ico|icns|bmp|woff2?|ttf|webp|jpe?g|gif|node|exe|dll|dylib|so|wasm|zip|dmg)$/iu

export const BLOCKED_TERM_DIGESTS = new Set([
  '03182498fd7be363be71e2f04163cbb72307da5a9eb1b97558e311712eb731af',
  '08c6291a8bad6e7e22ccfb5c901a073aaac78f04fa396f55c3e7a60707e0bebe',
  '0d2c02899f77dd47cdbc1c94dd5c299ef4e30ec5fdd157311c025f96e6b329d3',
  '0d9f009e2022e2db320c02620478ff24e1ba88921ada078e3bf03f82946f2187',
  '1207be010ca87e8b91d21bab21a374a160d46a64720567522597c673472ff41e',
  '20af0f566d888aabc6df6cb2f1f7dac9641ec3b7a88e3862feedf51e5beb1109',
  '2122664b9f697cc742c285ff65fb6d8b63669880d775591d749de7dd57bc3999',
  '24317daa7024c2ed5d40f1dc744901c02ad30c44f5851b220c0761d300424c30',
  '279a3bd6b7f46efe2ff1e4c02e501c7dbb1573463e418447b966acad7fdc8886',
  '2c798cd166bbfbb425bd410895f899e1e650a16210aafcec991e5aefd81f4dd4',
  '2ea192ec52026f7a026546a9b7e06f8bf76619d7bd7744dc7da7cf1322dcfc3a',
  '33623c6996f296abc1cca1264233ec39e4191393a04a24c70130c3608475eb9a',
  '336441b5c3dbf6422506a07b774e0834e22afec576a4f9421d35ed03fa0e5ac5',
  '39491c7bb20d728518a12439a2704a214f92d1d1f7ae8d496d9531bc3a7a2e02',
  '3d15118bee8c455562b2084c18054a6dbc7442e9b1e4c90e933f52a56b1b2521',
  '3f04d0e354739e2af6ad1ebdd1b20c7acdd7cae2de2605365bf4ea0946ca218b',
  '45cdb0974d81fca425b1210205bfea54ab1c80b52aea54cba53078285f969647',
  '586cec555e801b39b5fa5d2c03790986591efae9ca534172661bac72b1c65036',
  '5f06104dd63b1b7cd4ed938eb6e3263d5dc18d865690f5d133763a50e5ffb3fd',
  '66d6de3f1daf3216fb8dcdee9f5a7776130620345d4e63883a205bcd11fd5057',
  '6d3061bc64c3e57f27375b9833eaf1ef4d240569c7311f4432d26fca21d2fe36',
  '6d33db2c618b9c88405809a104670e8764b4d01bf3c6380f8a7aebfca7605f0a',
  '77686ac90657a5c7ac959b6eb24f17cc3459966ffaddb97a28fb2903e5996936',
  '83b11052fd92a3cdde9f37f3b02bf9307e2bc37bcd4b3790f956f6c81c7dbb33',
  '9373388dca429f5c1630ca5cfee0728a3f0c142e0091f533e22a49bdd212d289',
  '9b2a26554ce5e23a3a668374c324d12b6aa0a26f833d3b5a6f60cbf43f74d55f',
  'a68a25a001abe2acc991d162c51ca3d3107e7a13fd4d360991afba590cf5b228',
  'ac141063180742817633f3105da9b26c723c033263fa27a32da515dfd6c2f0e8',
  'ae724446b1dfc19f344365954d0ee49bdfac70f9c0a6f8df44781e1283f3f368',
  'b0a2a91d5e4caf315f778ce75b3b1af46d6b77ece3edcd7647b16a573b966b88',
  'b77af327598566199e9848f30ae8ebe90fb0815a6375f46780748802e28f19db',
  'c212094746acf705a44217deefaf47d9c75b4bd323147340a567f01e7b083edc',
  'c42a1c188bc7fa34c96b60842232275f88b4e264983791d083edc4b1e1cc805d',
  'd8be1b319d9fe577bdac252d6f4208af634304d2ba61d37afc9b6770f40d1242',
  'e0fc26fe199a5249edb23ad33f89ac0cdebcd9c5e7d66d80f0c19199c822d02b',
  'f2e305f5981c609d61e875c3eb1304f5965eed0e37ea891aa89727a4030a24ce',
  'fb36f3aec8a5f6b2a41f7568b22e1865c2c300c520ce10a33750cb85fb603c85',
  'fbfd875414d8e5d0257f3ace8c7ff618a7e4cf7598b686960310d5df9e33f5bd',
  'fdde73ef8388a5aa466284e344959821faed784a8cac5bf8188a39e756069331',
])
export const ALLOWED_SYNTHETIC_USERNAMES = new Set([
  'alice',
  'alice smith',
  'bob',
  'dev',
  'example',
  'host',
  'person',
  'runner',
  'secret',
  'secret-owner',
  'studio',
  'test',
  'user',
])

const tokenDigests = new Map()
function blockedToken(token, blockedDigests) {
  if (token.length < 3 || token.length > 64) return false
  const lower = token.toLowerCase()
  let digest = tokenDigests.get(lower)
  if (!digest) {
    digest = hash('sha256', 'pact-pub-guard-v1:' + lower)
    if (tokenDigests.size >= 4096) tokenDigests.clear()
    tokenDigests.set(lower, digest)
  }
  return blockedDigests.has(digest)
}

// Returns true for a privacy violation. Window edges do not imply word boundaries.
export function inspectPrivacyText(
  text,
  {
    blockedDigests = BLOCKED_TERM_DIGESTS,
    publicDocument = false,
    leftCut = false,
    rightCut = false,
  } = {},
) {
  if (/atlassian\.net/iu.test(text)) return true
  const homes = [
    /\/Users\/([^\s\\/"'\x60()[\]{},;:<>]+)(?: +([^\s\\/"'\x60()[\]{},;:<>]+)(?=[\\/]))?/gu,
    /[A-Z]:[\\/]+Users[\\/]+([^\s\\/"'\x60()[\]{},;:<>]+)(?: +([^\s\\/"'\x60()[\]{},;:<>]+)(?=[\\/]))?/giu,
  ]
  for (const pattern of homes) {
    for (const match of text.matchAll(pattern)) {
      if (publicDocument) return true
      if (rightCut && match.index + match[0].length === text.length && match[0].length <= 64)
        continue
      const username = match[2] ? match[1] + ' ' + match[2] : match[1]
      if (!ALLOWED_SYNTHETIC_USERNAMES.has(username.toLowerCase())) return true
    }
  }
  for (const match of text.matchAll(/[A-Za-z0-9]+(?:[-.][A-Za-z0-9]+)*/gu)) {
    const token = match[0]
    if (token.length < 3) continue
    const start = match.index
    const end = start + token.length
    const partialStart = leftCut && (start === 0 || (start === 1 && /[-.]/u.test(text[0])))
    const partialEnd =
      rightCut && (end === text.length || (end === text.length - 1 && /[-.]/u.test(text[end])))
    if (!partialStart && !partialEnd && blockedToken(token, blockedDigests)) return true
    if (!/[-.]/u.test(token)) continue
    let previousStart
    for (const part of token.matchAll(/[A-Za-z0-9]+/gu)) {
      if (leftCut && start + part.index === 0) continue
      const partEnd = part.index + part[0].length
      if (rightCut && start + partEnd === text.length) continue
      if (blockedToken(part[0], blockedDigests)) return true
      if (previousStart !== undefined && token[part.index - 1] === '-') {
        if (blockedToken(token.slice(previousStart, partEnd), blockedDigests)) return true
      }
      previousStart = part.index
    }
  }
  return false
}

function validatePaths(paths) {
  if (paths.length > publicationLimits.paths)
    throw new Error('Publication path count exceeds its bound')
  let bytes = 0
  for (const path of paths) {
    const size = Buffer.byteLength(path)
    bytes += size + 1
    if (size > publicationLimits.singlePathBytes || bytes > publicationLimits.pathBytes)
      throw new Error('Publication path bytes exceed their bound')
  }
}
export const publicDocuments = new Set([
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'AGENTS.md',
  'docs/product/requirements.md',
  'docs/technical-foundation.md',
  'apps/desktop/PRODUCT.md',
  'apps/desktop/DESIGN.md',
  'apps/web/README.md',
  'packages/remote-relay/README.md',
])
const designReferences = new Set(
  ['opaque-light', 'opaque-dark', 'translucent-light', 'translucent-dark'].map(
    (name) => `apps/desktop/design-references/main-workspace/${name}.png`,
  ),
)

export function publicationProblems(files, privatePaths = new Set()) {
  if (files.size > publicationLimits.paths)
    throw new Error('Publication path count exceeds its bound')
  validatePaths([...files.keys()])
  const problems = []
  let problemBytes = 0
  const problem = (message) => {
    problemBytes += Buffer.byteLength(message)
    if (
      problems.length >= publicationLimits.problems ||
      problemBytes > publicationLimits.problemBytes
    )
      throw new Error('Publication diagnostics exceed their bound')
    problems.push(message)
  }
  let documentBytes = 0
  const paths = new Set(files.keys())
  for (const [path, contents] of files) {
    if (inspectPrivacyText('/' + path)) {
      problem('<redacted>: personal or private development context')
      continue
    }
    if (
      /(?:^|\/)(?:node_modules|out|dist|release|coverage|test-results|playwright-report|\.pact-data|\.git|\.ssh|\.aws|\.codex|\.claude)(?:\/|$)/u.test(
        path,
      ) ||
      /^docs\/(?:plans|deliveries|delivery-evidence)\//u.test(path) ||
      path.startsWith('tests/e2e/env/') ||
      /(?:^|\/)(?:auth\.json|credentials(?:\.json)?|\.gitleaksignore|\.env(?:\.(?!example$)[^/]+)?)$/iu.test(
        path,
      ) ||
      /\.(?:pem|key|p12|pfx|cer|mobileprovision|sqlite(?:-(?:wal|shm))?|db(?:-(?:wal|shm))?|log|tsbuildinfo)$/iu.test(
        path,
      )
    )
      problem(`${path}: private, generated or historical material is not publishable`)
    if (/\.(?:md|mdx|rst|txt|pdf|docx|pptx|xlsx)$/iu.test(path) && !publicDocuments.has(path))
      problem(`${path}: document is outside the reviewed public allowlist`)
    if (path.includes('/.impeccable/') && path !== 'apps/desktop/.impeccable/design.json')
      problem(`${path}: unreviewed design-tool data`)
    if (path.includes('/design-references/') && !designReferences.has(path))
      problem(`${path}: unreviewed visual reference`)
    if (!publicDocuments.has(path)) {
      if (privatePaths.has(path) || (Buffer.isBuffer(contents) && inspectTextBlob(contents)))
        problem(`${path}: personal or private development context`)
      continue
    }
    if (!Buffer.isBuffer(contents)) throw new Error('Publication document content is unavailable')
    documentBytes += contents.length
    if (
      contents.length > publicationLimits.documentBytes ||
      documentBytes > publicationLimits.totalDocumentBytes
    )
      throw new Error('Publication document bytes exceed their bound')
    const text = contents.toString('utf8')
    if (/[\u3400-\u9fff]/u.test(text)) problem(`${path}: public documentation must be English`)
    if (inspectPrivacyText(text, { publicDocument: true }))
      problem(`${path}: personal or private development context`)
    for (const match of text.matchAll(/\]\(([^)]+)\)/gu)) {
      const link = match[1].split('#')[0]
      if (!link || /^(?:https?:|mailto:)/u.test(link)) continue
      const target = relative(root, resolve(root, dirname(path), link)).replaceAll('\\', '/')
      if (isAbsolute(target) || target === '..' || target.startsWith('../'))
        problem(`${path}: local link escapes the repository`)
      else if (!paths.has(target)) problem(`${path}: unavailable local link`)
    }
  }
  for (const path of [
    ...publicDocuments,
    'LICENSE',
    ...designReferences,
    'apps/desktop/.impeccable/design.json',
  ])
    if (!paths.has(path)) problem(`${path}: required public material is missing`)
  return problems
}

// Positional reads repeat the last 256 bytes without allocating another chunk.
// Trim UTF-8 continuation bytes at the left and defer incomplete sequences on the right.
function inspectWindows(size, readWindow) {
  for (let offset = 0; offset < size; offset += chunkBytes - overlapBytes) {
    const window = readWindow(offset, Math.min(chunkBytes, size - offset))
    if (!offset && window.subarray(0, 8192).includes(0)) return false
    if (size > textBytes) throw new Error('Publication text bytes exceed their bound')
    const rightCut = offset + window.length < size
    let start = 0
    if (offset) while (start < 3 && (window[start] & 0xc0) === 0x80) start++
    const text = new TextDecoder().decode(window.subarray(start), { stream: rightCut })
    if (inspectPrivacyText(text, { leftCut: offset > 0, rightCut })) return true
    if (!rightCut) break
  }
  return false
}

function inspectTextBlob(blob) {
  return inspectWindows(blob.length, (offset, length) => blob.subarray(offset, offset + length))
}

function inspectWorkingTree(paths, visit) {
  const base = realpathSync.native(root)
  const buffer = Buffer.alloc(chunkBytes)
  for (const path of paths) {
    const file = resolve(base, path)
    // O_NOFOLLOW covers only the final component. Reject redirected parents too.
    if (realpathSync.native(dirname(file)) !== dirname(file) || !lstatSync(file).isFile())
      throw new Error('Expected a regular publication file')
    if (binaryExtension.test(path)) continue
    const fd = openSync(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) throw new Error('Expected a regular publication file')
      visit(path, stat.size, (offset, length) => {
        const target = publicDocuments.has(path) ? Buffer.alloc(length) : buffer.subarray(0, length)
        let used = 0
        while (used < length) {
          const count = readSync(fd, target, used, length - used, offset + used)
          if (!count) throw new Error('Incomplete publication file')
          used += count
        }
        return target
      })
      if (fstatSync(fd).size !== stat.size)
        throw new Error('Publication file changed during inspection')
    } finally {
      closeSync(fd)
    }
  }
}

function git(args, maxBuffer, input) {
  return execFileSync('git', args, {
    cwd: root,
    input,
    timeout: 10_000,
    maxBuffer,
    stdio: 'pipe',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  })
}

// Query sizes by index OID first so a batch of individually valid files fits the byte budget.
function inspectIndex(index, visit) {
  const entries = [...index].filter(([path]) => !binaryExtension.test(path))
  if (!entries.length) return
  const input = entries.map(([, oid]) => oid + '\n').join('')
  const headers = git(['cat-file', '--batch-check'], entries.length * 96, input)
    .toString('utf8')
    .split('\n')
  if (headers.length !== entries.length + 1 || headers.pop() !== '')
    throw new Error('Incomplete Git metadata')
  let batch = []
  let bytes = 0
  function flush() {
    const output = git(
      ['cat-file', '--batch'],
      batchBytes,
      batch.map(({ oid }) => oid + '\n').join(''),
    )
    let offset = 0
    for (const { path, header, size } of batch) {
      const start = offset + header.length + 1
      const end = start + size
      if (output.toString('utf8', offset, start) !== header + '\n' || output[end] !== 10)
        throw new Error('Invalid Git blob response')
      visit(path, size, (position, length) => {
        const slice = output.subarray(start + position, start + position + length)
        // Retained documents must not pin the batch buffer.
        return publicDocuments.has(path) ? Buffer.from(slice) : slice
      })
      offset = end + 1
    }
    if (offset !== output.length) throw new Error('Unexpected Git blob data')
    batch = []
    bytes = 0
  }
  for (const [i, [path, oid]] of entries.entries()) {
    const header = headers[i]
    const size = Number(header.split(' ')[2])
    if (!Number.isSafeInteger(size) || size < 0 || header !== oid + ' blob ' + size)
      throw new Error('Invalid Git blob metadata')
    const entryBytes = header.length + size + 2
    if (entryBytes > batchBytes) throw new Error('Publication blob exceeds batch bound')
    if (batch.length === 64 || bytes + entryBytes > batchBytes) flush()
    batch.push({ path, oid, header, size })
    bytes += entryBytes
  }
  if (batch.length) flush()
}

function parseListing(listing) {
  const records = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(listing)
    .split('\0', publicationLimits.paths + 2)
  if (records.pop() !== '' || records.length > publicationLimits.paths)
    throw new Error('Invalid publication path list')
  return records
}

export function checkPublication(args = process.argv.slice(2)) {
  if (args.some((arg) => arg !== '--staged') || args.length > 1)
    throw new Error('Only --staged is supported')
  const staged = args.includes('--staged')
  const listing = git(
    staged
      ? ['ls-files', '--stage', '-z']
      : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    publicationLimits.pathBytes + (staged ? publicationLimits.paths * 80 : 0),
  )
  const records = parseListing(listing)
  const deleted = new Set(
    staged ? [] : parseListing(git(['ls-files', '--deleted', '-z'], publicationLimits.pathBytes)),
  )
  const files = new Map()
  const index = new Map()
  for (const record of records) {
    if (deleted.has(record)) continue
    if (staged) {
      const match = /^100(?:644|755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/su.exec(record)
      if (!match) throw new Error('Expected an unambiguous regular index file')
      index.set(match[2], match[1])
      files.set(match[2], undefined)
    } else files.set(record, undefined)
  }
  validatePaths([...files.keys()])
  const privatePaths = new Set()
  let documentBytes = 0
  function visit(path, size, read) {
    if (publicDocuments.has(path)) {
      documentBytes += size
      if (
        size > publicationLimits.documentBytes ||
        documentBytes > publicationLimits.totalDocumentBytes
      )
        throw new Error('Publication document bytes exceed their bound')
      files.set(path, read(0, size))
    } else if (inspectWindows(size, read)) privatePaths.add(path)
  }
  if (staged) inspectIndex(index, visit)
  else inspectWorkingTree(files.keys(), visit)
  const problems = publicationProblems(files, privatePaths)
  for (const problem of problems) console.error(problem)
  if (!problems.length) console.log(`Publication policy passed for ${files.size} files.`)
  return problems.length ? 1 : 0
}

if (isScriptEntry(import.meta.url))
  try {
    process.exitCode = checkPublication()
  } catch {
    console.error('Publication policy could not inspect the complete file set')
    process.exitCode = 1
  }
