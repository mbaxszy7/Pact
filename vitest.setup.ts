import { preloadLocaleCatalog } from './packages/i18n/src/renderer.js'

// Preload the lazy zh-Hans renderer catalog once per Vitest worker so synchronous bilingual UI
// unit tests see translated copy on render 0 without bundling zh-Hans into production English entries.
await preloadLocaleCatalog('zh-Hans')
