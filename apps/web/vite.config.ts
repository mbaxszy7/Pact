import type { Plugin } from 'vite'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const rendererNodeModules = resolve(import.meta.dirname, '../../packages/renderer/node_modules')

/**
 * Stamps the emitted `dist/client/sw.js` with a deterministic build ID and entry asset list
 * derived from the Vite bundle so every frontend build triggers a clean SW cache generation
 * without leaving stale assets or deleting unrelated same-origin caches.
 */
function stampPactServiceWorker(): Plugin {
  const entryAssets: string[] = []
  let outDir = resolve(import.meta.dirname, 'dist/client')

  return {
    name: 'pact-web-stamp-sw',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    generateBundle(_options, bundle) {
      entryAssets.length = 0
      const hash = createHash('sha256')
      const sortedNames = Object.keys(bundle).toSorted()
      for (const fileName of sortedNames) {
        const item = bundle[fileName]
        hash.update(fileName)
        if (item?.type === 'chunk' && item.isEntry) {
          entryAssets.push(`/${fileName}`)
          for (const css of item.viteMetadata?.importedCss ?? []) {
            entryAssets.push(`/${css}`)
          }
        }
      }
      entryAssets.sort()
      entryAssets.push(hash.digest('hex').slice(0, 12))
    },
    async closeBundle() {
      const swPath = resolve(outDir, 'sw.js')
      let source: string
      try {
        source = await readFile(swPath, 'utf8')
      } catch {
        return
      }
      const buildId = entryAssets.pop() ?? 'dev'
      const assetsJson = JSON.stringify(Array.from(new Set(entryAssets)))
      const stamped = source
        .replace('__PACT_WEB_BUILD_ID__', buildId)
        .replace('/* __PACT_WEB_BUILD_ASSETS__ */ []', assetsJson)
      await writeFile(swPath, stamped, 'utf8')
    },
  }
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
