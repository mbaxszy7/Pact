import type { Plugin } from 'vite'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { defineConfig } from 'vite'

const rendererNodeModules = resolve(import.meta.dirname, '../../packages/renderer/node_modules')

/**
 * Stamps the emitted `dist/client/sw.js` with a deterministic build ID and entry asset list
 * derived from the Vite bundle, `sw.js` template, and all emitted files under `outDir` so every
 * frontend, SW, manifest, or icon update triggers a clean SW cache generation without leaving
 * stale assets or deleting unrelated same-origin caches.
 */
export function stampPactServiceWorker() {
  const entryAssets: string[] = []
  let bundleNames: string[] = []
  let outDir = resolve(import.meta.dirname, 'dist/client')

  return {
    name: 'pact-web-stamp-sw',
    apply: 'build' as const,
    configResolved(config: { readonly root: string; readonly build: { readonly outDir: string } }) {
      outDir = resolve(config.root, config.build.outDir)
    },
    generateBundle(
      _options: unknown,
      bundle: Record<
        string,
        {
          readonly type?: string
          readonly isEntry?: boolean
          readonly viteMetadata?: { readonly importedCss?: ReadonlySet<string> }
        }
      >,
    ) {
      entryAssets.length = 0
      bundleNames = Object.keys(bundle).toSorted()
      for (const fileName of bundleNames) {
        const item = bundle[fileName]
        if (item?.type === 'chunk' && item.isEntry) {
          entryAssets.push(`/${fileName}`)
          for (const css of item.viteMetadata?.importedCss ?? []) {
            entryAssets.push(`/${css}`)
          }
        }
      }
      entryAssets.sort()
    },
    async closeBundle() {
      const swPath = resolve(outDir, 'sw.js')
      let source: string
      try {
        source = await readFile(swPath, 'utf8')
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
        throw error
      }
      const hash = createHash('sha256')
      hash.update('sw-template\0')
      hash.update(source)
      hash.update('\0')
      for (const fileName of bundleNames) {
        hash.update(`bundle:${fileName}\0`)
      }
      const bundleNameSet = new Set(bundleNames)
      const entries = await readdir(outDir, { withFileTypes: true, recursive: true })
      const files = entries
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const fullPath = resolve(entry.parentPath, entry.name)
          const relPath = relative(outDir, fullPath).replaceAll('\\', '/')
          return { fullPath, relPath }
        })
        .filter((file) => file.relPath !== 'sw.js' && !bundleNameSet.has(file.relPath))
        .toSorted((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
      const fileBytes = await Promise.all(files.map((file) => readFile(file.fullPath)))
      for (let i = 0; i < files.length; i += 1) {
        hash.update(`public:${files[i]!.relPath}\0`)
        hash.update(fileBytes[i]!)
        hash.update('\0')
      }
      const buildId = hash.digest('hex').slice(0, 12)
      const assetsJson = JSON.stringify(Array.from(new Set(entryAssets)))
      const stamped = source
        .replace('__PACT_WEB_BUILD_ID__', buildId)
        .replace('/* __PACT_WEB_BUILD_ASSETS__ */ []', assetsJson)
      await writeFile(swPath, stamped, 'utf8')
    },
  } satisfies Plugin
}

export default defineConfig({
  plugins: [react(), tailwindcss(), stampPactServiceWorker()],
  publicDir: 'public',
  resolve: {
    alias: {
      '@fontsource-variable/google-sans-flex': resolve(
        rendererNodeModules,
        '@fontsource-variable/google-sans-flex',
      ),
      '@fontsource-variable/google-sans-code': resolve(
        rendererNodeModules,
        '@fontsource-variable/google-sans-code',
      ),
    },
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    target: 'es2022',
  },
})
