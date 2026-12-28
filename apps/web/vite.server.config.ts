import { defineConfig } from 'vite'

export default defineConfig({
  envDir: false,
  publicDir: false,
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: 'src/server/cli.ts',
    target: 'node24',
    outDir: 'dist/server',
    emptyOutDir: true,
    rollupOptions: {
      external: [/^node:/u],
      output: { format: 'es', entryFileNames: 'cli.js', inlineDynamicImports: true },
    },
  },
})
