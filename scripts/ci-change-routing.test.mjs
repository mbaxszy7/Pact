import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { classifyChangedFiles, main } from './ci-change-routing.mjs'

void test('fails closed on empty, invalid, or traversal file lists', () => {
  for (const input of [null, [], ['../outside.md'], ['/abs/path.md'], ['docs/guide.md', '']]) {
    assert.deepEqual(classifyChangedFiles(input), { docsOnly: false, runWinNative: true })
  }
})

void test('recognizes pure documentation changes while rejecting mixed or script changes', () => {
  assert.deepEqual(
    classifyChangedFiles(['README.md', 'CONTRIBUTING.md', 'docs/technical-foundation.md']),
    { docsOnly: true, runWinNative: false },
  )
  assert.deepEqual(classifyChangedFiles(['README.md', 'scripts/ci.mjs']), {
    docsOnly: false,
    runWinNative: true,
  })
})

void test('skips Windows native job for pure Renderer UI changes but triggers it for native/main/utility/workflow paths', () => {
  assert.deepEqual(
    classifyChangedFiles([
      'apps/desktop/src/renderer/src/App.tsx',
      'packages/i18n/src/catalogs/en/workspace.ts',
      'tests/e2e/golden/01-launch-and-db-migration.spec.ts',
    ]),
    { docsOnly: false, runWinNative: false },
  )
  for (const path of [
    'apps/desktop/src/main/index.ts',
    'apps/desktop/src/utility/conversation/codex-agent-adapter.ts',
    'packages/contracts/src/index.ts',
    'packages/persistence/src/pact-database.ts',
    '.github/workflows/ci-native.yml',
    'scripts/run-e2e-windows.mjs',
    'tests/native/native-harness.ts',
  ]) {
    assert.deepEqual(classifyChangedFiles([path]), { docsOnly: false, runWinNative: true }, path)
  }
})

void test('CLI writes conservative fallback outputs when SHAs are missing or invalid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pact-routing-test-'))
  const out = join(dir, 'github-output.txt')
  try {
    const result = await main(['--base', 'invalid', '--head', 'invalid'], { GITHUB_OUTPUT: out })
    assert.deepEqual(result, { docsOnly: false, runWinNative: true })
    assert.equal(await readFile(out, 'utf8'), 'docs_only=false\nrun_win_native=true\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
