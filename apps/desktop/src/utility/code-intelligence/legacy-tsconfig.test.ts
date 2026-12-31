import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { analyzeTsConfigCompatibility, usesLegacyTsConfig } from './legacy-tsconfig'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    // oxlint-disable-next-line no-await-in-loop -- Clean up temp directories sequentially.
    await cleanups.pop()!()
  }
})

async function makeTempRepo(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-legacy-tsconfig-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('usesLegacyTsConfig', () => {
  it('returns false for modern bundler/nodenext configs without baseUrl', async () => {
    const repoRoot = await makeTempRepo()
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
        },
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(false)
  })

  it('detects baseUrl and legacy moduleResolution with JSONC comments and trailing commas', async () => {
    const repoRoot = await makeTempRepo()
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      [
        '{',
        '  // enterprise Angular config with URL-like comment string',
        '  "compilerOptions": {',
        '    /* legacy baseUrl */',
        '    "baseUrl": "./src",',
        '    "moduleResolution": "node",',
        '  },',
        '}',
      ].join('\n'),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(true)
  })

  it('follows extends chains and project references inside repoRoot, and rejects parent escapes', async () => {
    const parentDir = await makeTempRepo()
    const repoRoot = join(parentDir, 'repo')
    await mkdir(join(repoRoot, 'apps/web/src'), { recursive: true })

    // Outside-repo config with baseUrl MUST be ignored when referenced via relative escape
    await writeFile(
      join(parentDir, 'outside.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src' } }),
    )
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        extends: '../outside.json',
        compilerOptions: { moduleResolution: 'bundler' },
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(false)

    // Now place legacy baseUrl inside an in-repo referenced tsconfig.app.json
    await writeFile(
      join(repoRoot, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'node10' } }),
    )
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        files: [],
        references: [{ path: './apps/web/tsconfig.app.json' }],
      }),
    )
    await writeFile(
      join(repoRoot, 'apps/web/tsconfig.app.json'),
      JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { strict: true },
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: join(repoRoot, 'apps/web'), repoRoot })).toBe(true)
  })

  it('respects child/multi-extends precedence, TS baseUrl empty-string semantics, and non-inherited base references', async () => {
    const repoRoot = await makeTempRepo()
    await writeFile(
      join(repoRoot, 'tsconfig.legacy-ref.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'node10' } }),
    )
    await writeFile(
      join(repoRoot, 'tsconfig.base.json'),
      JSON.stringify({
        compilerOptions: { moduleResolution: 'node10', baseUrl: './src' },
        // References in a pure `extends` base are NOT inherited by TS.
        references: [{ path: './tsconfig.legacy-ref.json' }],
      }),
    )
    await writeFile(
      join(repoRoot, 'tsconfig.modern.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler', baseUrl: null } }),
    )
    // Child overrides inherited moduleResolution & clears baseUrl with null -> modern (false),
    // and base.json's references do NOT trigger legacy mode.
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: { moduleResolution: 'bundler', baseUrl: null },
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(false)

    // In TS 5.9.3, baseUrl: "" is a valid file path resolving to the config dir -> legacy (true).
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { moduleResolution: 'bundler', baseUrl: '' },
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(true)

    // Multi-extends: later base overrides earlier legacy base -> modern (false)
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        extends: ['./tsconfig.base.json', './tsconfig.modern.json'],
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(false)

    // Multi-extends: later legacy base overrides earlier modern base -> legacy (true)
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        extends: ['./tsconfig.modern.json', './tsconfig.base.json'],
      }),
    )
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(true)
  })

  it('discovers custom angular.json tsConfig targets and node_modules package extends within repoRoot', async () => {
    const repoRoot = await makeTempRepo()
    await mkdir(join(repoRoot, 'projects/portal/config'), { recursive: true })
    await mkdir(join(repoRoot, 'node_modules/@acme/tsconfig'), { recursive: true })

    await writeFile(
      join(repoRoot, 'node_modules/@acme/tsconfig/angular-legacy.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: './src',
          moduleResolution: 'node',
        },
      }),
    )
    // Root tsconfig is modern and has no references to projects/portal/config/tsconfig.custom.json
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { moduleResolution: 'bundler' },
      }),
    )
    await writeFile(
      join(repoRoot, 'projects/portal/config/tsconfig.custom.json'),
      JSON.stringify({
        extends: '@acme/tsconfig/angular-legacy.json',
        compilerOptions: { strict: true },
      }),
    )
    await writeFile(
      join(repoRoot, 'angular.json'),
      JSON.stringify({
        version: 1,
        projects: {
          portal: {
            architect: {
              build: {
                options: {
                  tsConfig: 'projects/portal/config/tsconfig.custom.json',
                },
              },
            },
          },
        },
      }),
    )

    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(true)
  })

  it('R07: detects legacy app/angular configs even when root tsconfig has 15+ modern references, prioritizes hintRelativePath, and reports indeterminate on budget exhaustion', async () => {
    const repoRoot = await makeTempRepo()
    const refs: Array<{ path: string }> = []
    for (let i = 0; i < 15; i += 1) {
      const refDir = join(repoRoot, `packages/mod-${i}`)
      // oxlint-disable-next-line no-await-in-loop -- Small deterministic fixture creation.
      await mkdir(refDir, { recursive: true })
      // oxlint-disable-next-line no-await-in-loop -- Small deterministic fixture creation.
      await writeFile(
        join(refDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
      )
      refs.push({ path: `./packages/mod-${i}` })
    }
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({ files: [], references: refs }),
    )
    await writeFile(
      join(repoRoot, 'tsconfig.app.json'),
      JSON.stringify({
        compilerOptions: { baseUrl: './src', moduleResolution: 'node' },
      }),
    )

    // Root references MUST NOT starve tsconfig.app.json before finding baseUrl
    expect(await analyzeTsConfigCompatibility({ cwd: repoRoot, repoRoot })).toBe('legacy')
    expect(await usesLegacyTsConfig({ cwd: repoRoot, repoRoot })).toBe(true)

    // Now make root & tsconfig.app modern, and place a legacy tsconfig under a nested subproject hinted by active file
    await writeFile(
      join(repoRoot, 'tsconfig.app.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
    )
    const nestedSub = join(repoRoot, 'apps/portal/src/app/+state')
    await mkdir(nestedSub, { recursive: true })
    await writeFile(
      join(repoRoot, 'apps/portal/tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src' } }),
    )
    expect(
      await analyzeTsConfigCompatibility(
        { cwd: repoRoot, repoRoot },
        undefined,
        undefined,
        'apps/portal/src/app/+state/selectors.ts',
      ),
    ).toBe('legacy')

    // Exhausting the 32-file budget across 40 modern referenced projects MUST return 'indeterminate' (not 'modern')
    const manyRefs: Array<{ path: string }> = []
    for (let i = 0; i < 40; i += 1) {
      const refDir = join(repoRoot, `libs/lib-${i}`)
      // oxlint-disable-next-line no-await-in-loop -- Small deterministic fixture creation.
      await mkdir(refDir, { recursive: true })
      // oxlint-disable-next-line no-await-in-loop -- Small deterministic fixture creation.
      await writeFile(
        join(refDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
      )
      manyRefs.push({ path: `./libs/lib-${i}` })
    }
    await writeFile(
      join(repoRoot, 'tsconfig.json'),
      JSON.stringify({ files: [], references: manyRefs }),
    )
    expect(await analyzeTsConfigCompatibility({ cwd: repoRoot, repoRoot })).toBe('indeterminate')

    // Depth > 6 extends chain truncation MUST return 'indeterminate' rather than falsely claiming 'modern'
    const deepRepo = await makeTempRepo()
    for (let d = 0; d <= 7; d += 1) {
      const next = d < 7 ? `./tsconfig.d${d + 1}.json` : undefined
      // oxlint-disable-next-line no-await-in-loop -- Sequential 8-level chain fixture.
      await writeFile(
        join(deepRepo, d === 0 ? 'tsconfig.json' : `tsconfig.d${d}.json`),
        JSON.stringify({
          ...(next ? { extends: next } : {}),
          compilerOptions: d === 7 ? { baseUrl: './src' } : { strict: true },
        }),
      )
    }
    expect(await analyzeTsConfigCompatibility({ cwd: deepRepo, repoRoot: deepRepo })).toBe(
      'indeterminate',
    )
  })
})
