import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

import {
  inspectPrivacyText,
  publicationLimits,
  publicationProblems,
  publicDocuments,
} from './check-publication.mjs'

function publicFiles() {
  const files = new Map([...publicDocuments].map((name) => [name, Buffer.from('English content')]))
  files.set('LICENSE', Buffer.from('Selected license'))
  files.set('apps/desktop/.impeccable/design.json', Buffer.from('{}'))
  for (const name of ['opaque-light', 'opaque-dark', 'translucent-light', 'translucent-dark'])
    files.set(`apps/desktop/design-references/main-workspace/${name}.png`, Buffer.alloc(0))
  return files
}

await test('publication retains development specifications, tool context and approved visual references', () => {
  assert.deepEqual(publicationProblems(publicFiles()), [])
})

await test('private inputs and historical documents fail even if forcibly staged', () => {
  for (const path of [
    '.codex/auth.json',
    'nested/private.key',
    'local.sqlite',
    'docs/plans/new.md',
    'CONTEXT.md',
    'docs/performance.md',
    'docs/testing.md',
    'tests/e2e/env/codex/auth.json',
    '.gitleaksignore',
    '.env',
    'packages/remote-relay/.env',
    'packages/remote-relay/.env.local',
  ]) {
    const files = publicFiles()
    files.set(path, Buffer.from('not a real secret'))
    assert.ok(publicationProblems(files).some((problem) => problem.startsWith(path)))
  }
  const withTemplate = publicFiles()
  withTemplate.set('packages/remote-relay/.env.example', Buffer.from('RELAY_DOMAIN=example.com\n'))
  assert.deepEqual(publicationProblems(withTemplate), [])
})

await test('a missing specification, untranslated text or link to deleted plans blocks publication', () => {
  const files = publicFiles()
  files.delete('docs/product/requirements.md')
  files.set('README.md', Buffer.from('[Old plan](docs/plans/old.md)'))
  files.set('CONTRIBUTING.md', Buffer.from('\u4e2d\u6587'))
  const problems = publicationProblems(files)
  assert.ok(problems.some((problem) => problem.startsWith('docs/product/requirements.md')))
  assert.ok(problems.some((problem) => problem.includes('unavailable local link')))
  assert.ok(problems.some((problem) => problem.includes('must be English')))
})

await test('a same-length sibling repository cannot masquerade as an in-repository link', () => {
  const files = publicFiles()
  files.set('README.md', Buffer.from('[Sibling](../Pact-secret/README.md)'))
  assert.ok(
    publicationProblems(files).some((problem) => problem.includes('escapes the repository')),
  )
})

await test('path counts, path bytes and document residency fail closed at their limits', () => {
  assert.throws(
    () =>
      publicationProblems(
        new Map(
          Array.from({ length: publicationLimits.paths + 1 }, (_, n) => [
            `source-${n}.ts`,
            undefined,
          ]),
        ),
      ),
    /path count/u,
  )
  assert.throws(
    () =>
      publicationProblems(
        new Map([['x'.repeat(publicationLimits.singlePathBytes + 1), undefined]]),
      ),
    /path bytes/u,
  )
  assert.throws(
    () =>
      publicationProblems(
        new Map(Array.from({ length: 1100 }, (_, n) => [`${n}-${'x'.repeat(1000)}`, undefined])),
      ),
    /path bytes/u,
  )
  const oversized = publicFiles()
  oversized.set('README.md', Buffer.alloc(publicationLimits.documentBytes + 1))
  assert.throws(() => publicationProblems(oversized), /document bytes/u)
  const aggregate = publicFiles()
  for (const path of [...publicDocuments].slice(0, 5))
    aggregate.set(path, Buffer.alloc(publicationLimits.documentBytes, 65))
  assert.throws(() => publicationProblems(aggregate), /document bytes/u)
})

await test('privacy inspection enforces opaque word digests, synthetic path allowlist, and chunk-boundary scans without echoing terms', () => {
  const synthWord = ['corp', 'alpha'].join('')
  const synthCompound = ['app', 'beta'].join('-')
  const customDigests = new Set([
    hash('sha256', 'pact-pub-guard-v1:' + synthWord),
    hash('sha256', 'pact-pub-guard-v1:' + synthCompound),
  ])

  assert.equal(
    inspectPrivacyText(`using ${synthWord} locally`, { blockedDigests: customDigests }),
    true,
  )
  assert.equal(
    inspectPrivacyText(`repo/${synthCompound}-win/src`, { blockedDigests: customDigests }),
    true,
  )
  // Mid-word substring must NOT false-positive on whole-word digests.
  assert.equal(
    inspectPrivacyText(`prefix${synthWord}suffix`, { blockedDigests: customDigests }),
    false,
  )

  // Synthetic home usernames are permitted in source/tests, rejected in public docs; real usernames fail everywhere.
  const privateUser = ['real', 'owner'].join('')
  const unixPrivatePath = ['', 'Users', privateUser, 'repo'].join('/')
  const winPrivatePath = ['C:', 'Users', privateUser, 'repo'].join('\\\\')
  const lowerWinPrivatePath = ['c:', 'users', privateUser, 'repo'].join('\\\\')
  assert.equal(
    inspectPrivacyText("const p = '/Users/alice/repo'", { publicDocument: false }),
    false,
  )
  assert.equal(
    inspectPrivacyText("const w = 'C:\\\\Users\\\\Alice Smith\\\\repo'", { publicDocument: false }),
    false,
  )
  assert.equal(
    inspectPrivacyText("const w = 'c:\\\\users\\\\alice\\\\repo'", { publicDocument: false }),
    false,
  )
  assert.equal(
    inspectPrivacyText("import { store } from 'packages/remote-relay/src/users/store.ts'", {
      publicDocument: false,
    }),
    false,
  )
  assert.equal(inspectPrivacyText("await fetch('/api/users/me')", { publicDocument: false }), false)
  assert.equal(
    inspectPrivacyText("const url = 'https://api.github.com/users/octocat'", {
      publicDocument: true,
    }),
    false,
  )
  assert.equal(
    inspectPrivacyText("const wrapped = '(/Users/alice)'", { publicDocument: false }),
    false,
  )
  assert.equal(inspectPrivacyText("const p = '/Users/alice/repo'", { publicDocument: true }), true)
  assert.equal(
    inspectPrivacyText(`const p = '${unixPrivatePath}'`, { publicDocument: false }),
    true,
  )
  assert.equal(inspectPrivacyText(`const w = '${winPrivatePath}'`, { publicDocument: false }), true)
  assert.equal(
    inspectPrivacyText(`const w = '${lowerWinPrivatePath}'`, { publicDocument: false }),
    true,
  )

  // Non-public source files inspected via publicationProblems catch unapproved user paths and chunk-boundary splits without echoing the username.
  const boundaryPayload = Buffer.from(
    'a'.repeat(65_530) + ` ${unixPrivatePath} ` + 'b'.repeat(256),
    'utf8',
  )
  const files = publicFiles()
  files.set('packages/example/src/sample.test.ts', boundaryPayload)
  const problems = publicationProblems(files)
  assert.ok(
    problems.includes(
      'packages/example/src/sample.test.ts: personal or private development context',
    ),
  )
  assert.ok(problems.every((line) => !line.includes(privateUser)))

  // Path-level privacy violation redacts the path itself.
  const badPathFiles = publicFiles()
  badPathFiles.set(['packages', 'Users', privateUser, 'file.ts'].join('/'), Buffer.from('ok'))
  const pathProblems = publicationProblems(badPathFiles)
  assert.ok(pathProblems.includes('<redacted>: personal or private development context'))
  assert.ok(pathProblems.every((line) => !line.includes(privateUser)))
})

await test('checkPublication CLI handles unstaged deletions, staged blobs, missing required docs, and symlinks fail-closed', () => {
  const tempRepo = mkdtempSync(join(tmpdir(), 'pact-pub-check-'))
  const scriptPath = resolve(import.meta.dirname, 'check-publication.mjs')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  const runGit = (args) =>
    execFileSync('git', args, { cwd: tempRepo, env: gitEnv, stdio: 'pipe', encoding: 'utf8' })
  const runCheck = (args = []) =>
    spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: tempRepo,
      env: { ...process.env, PACT_CI_WORKSPACE: tempRepo },
      encoding: 'utf8',
    })
  const writeRepoFile = (relPath, content) => {
    const full = join(tempRepo, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  try {
    runGit(['init', '-q'])
    for (const [relPath, content] of publicFiles()) writeRepoFile(relPath, content)
    writeRepoFile('packages/demo/tracked.ts', 'export const x = 1\n')
    runGit(['add', '.'])

    assert.equal(runCheck().status, 0)
    assert.equal(runCheck(['--staged']).status, 0)

    // Stage a private path then delete it from the working tree without staging the deletion.
    const privateUser = ['real', 'owner'].join('')
    const unixPrivatePath = ['', 'Users', privateUser, 'repo'].join('/')
    writeRepoFile('packages/demo/private.ts', `export const home = '${unixPrivatePath}'\n`)
    runGit(['add', 'packages/demo/private.ts'])
    unlinkSync(join(tempRepo, 'packages/demo/private.ts'))

    const worktreeAfterUnstagedDelete = runCheck()
    assert.equal(worktreeAfterUnstagedDelete.status, 0)

    const stagedWithPrivateBlob = runCheck(['--staged'])
    assert.equal(stagedWithPrivateBlob.status, 1)
    assert.ok(
      stagedWithPrivateBlob.stderr.includes(
        'packages/demo/private.ts: personal or private development context',
      ),
    )
    assert.ok(!stagedWithPrivateBlob.stderr.includes(privateUser))

    // Remove the private file from the index and delete a required public doc in the working tree.
    runGit(['rm', '-f', '--quiet', '--ignore-unmatch', 'packages/demo/private.ts'])
    unlinkSync(join(tempRepo, 'README.md'))

    const missingRequiredDoc = runCheck()
    assert.equal(missingRequiredDoc.status, 1)
    assert.ok(missingRequiredDoc.stderr.includes('README.md: required public material is missing'))
    assert.ok(
      !missingRequiredDoc.stderr.includes(
        'Publication policy could not inspect the complete file set',
      ),
    )

    // Restore README.md and replace a tracked file with a symlink -> must fail closed.
    writeRepoFile('README.md', 'English content')
    unlinkSync(join(tempRepo, 'packages/demo/tracked.ts'))
    symlinkSync('../../README.md', join(tempRepo, 'packages/demo/tracked.ts'))

    const symlinkResult = runCheck()
    assert.equal(symlinkResult.status, 1)
    assert.ok(
      symlinkResult.stderr.includes('Publication policy could not inspect the complete file set'),
    )
  } finally {
    rmSync(tempRepo, { recursive: true, force: true })
  }
})
