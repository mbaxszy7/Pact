import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('electron-vite optimizeDeps & renderer reload backdrop (R10–R11)', () => {
  it('R10: pre-declares every non-worker/non-css Monaco and lazy renderer bare import in electron.vite.config.ts optimizeDeps.include', async () => {
    const desktopRoot = resolve(import.meta.dirname, '../..')
    const rendererSrc = resolve(desktopRoot, '../../packages/renderer/src')
    const viteConfigModule = await import('../../electron.vite.config')
    const resolvedConfig =
      typeof viteConfigModule.default === 'function'
        ? viteConfigModule.default({ command: 'serve', mode: 'development' })
        : viteConfigModule.default
    const includeSet = new Set(resolvedConfig.renderer?.optimizeDeps?.include ?? [])

    const discovered = new Set<string>()
    const collect = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          collect(full)
        } else if (/\.(?:ts|tsx)$/u.test(entry.name) && !/\.test\.(?:ts|tsx)$/u.test(entry.name)) {
          const text = readFileSync(full, 'utf8')
          for (const match of text.matchAll(
            /(?:from\s+|import\s*\(\s*|import\s+)['"]([^.'"][^'"]*)['"]/gu,
          )) {
            const spec = match[1]!
            if (spec.includes('?worker') || spec.endsWith('.css')) continue
            if (
              spec.startsWith('monaco-editor/') ||
              spec === '@xterm/xterm' ||
              spec === '@xterm/addon-fit' ||
              spec === 'mermaid' ||
              spec === 'katex' ||
              spec === 'gitdiff-parser'
            ) {
              discovered.add(spec)
            }
          }
        }
      }
    }
    collect(rendererSrc)

    expect(discovered.size).toBeGreaterThanOrEqual(70)
    const missing = [...discovered].filter((spec) => !includeSet.has(spec)).toSorted()
    expect(missing).toEqual([])
  })

  it('R11: defines @layer base reload backdrop fallbacks and translucent transparency in renderer index.html', () => {
    const indexHtml = readFileSync(resolve(import.meta.dirname, '../renderer/index.html'), 'utf8')
    expect(indexHtml).toMatch(/@layer base\s*\{/u)
    expect(indexHtml).toContain('var(--pact-canvas, #ebf5ff)')
    expect(indexHtml).toContain('var(--pact-canvas, #0f1720)')
    expect(indexHtml).toMatch(
      /html\[data-material='translucent'\]\s*\{\s*background:\s*transparent;\s*\}/u,
    )
  })
})
