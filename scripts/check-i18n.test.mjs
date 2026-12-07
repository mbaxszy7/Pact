import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { checkI18nCatalogs } from './check-i18n.mjs'

function createFixtureRoot() {
  return mkdtempSync(join(tmpdir(), 'pact-i18n-check-'))
}

void test('checkI18nCatalogs passes on the live repository catalogs', async () => {
  const result = await checkI18nCatalogs()
  assert.equal(result.problems.length, 0, result.problems.join('\n'))
  assert.deepEqual(result.locales, ['en', 'zh-Hans'])
  assert.ok(result.canonicalKeys > 0)
})

void test('checkI18nCatalogs detects missing keys, extra keys, empty values, placeholder mismatches, and unused keys', async () => {
  const root = createFixtureRoot()
  try {
    mkdirSync(join(root, 'packages/i18n/src/catalogs/en'), { recursive: true })
    mkdirSync(join(root, 'packages/i18n/src/catalogs/zh-Hans'), { recursive: true })
    mkdirSync(join(root, 'apps/desktop/src/renderer/src'), { recursive: true })

    writeFileSync(
      join(root, 'packages/i18n/src/catalogs/en/sample.ts'),
      `export const enSample = {
        'a.greeting': 'Hello {name}',
        'a.missing_in_zh': 'Present only in en',
        'a.empty': '   ',
        'a.used': 'Referenced',
      } as const\n`,
    )
    writeFileSync(
      join(root, 'packages/i18n/src/catalogs/zh-Hans/sample.ts'),
      `export const zhSample = {
        'a.greeting': '你好 {wrongParam}',
        'a.empty': '非空',
        'a.used': '已引用',
        'a.extra_in_zh': '多余条目',
      }\n`,
    )
    writeFileSync(
      join(root, 'apps/desktop/src/renderer/src/view.tsx'),
      `export const label = t('a.used')\n`,
    )

    const result = await checkI18nCatalogs(root, { checkUnused: true })
    assert.ok(result.problems.some((p) => p.includes('missing key "a.missing_in_zh"')))
    assert.ok(result.problems.some((p) => p.includes('extra key "a.extra_in_zh"')))
    assert.ok(result.problems.some((p) => p.includes('key "a.empty" must not be empty')))
    assert.ok(result.problems.some((p) => p.includes('key "a.greeting" placeholder mismatch')))
    assert.ok(result.unusedKeys.includes('a.greeting'))
    assert.ok(!result.unusedKeys.includes('a.used'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
