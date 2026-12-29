import { createRequire } from 'node:module'

// Keep import.meta in an ESM module even when the caller is checked as CommonJS.
export function requireClaudeSdk(): unknown {
  return createRequire(typeof __filename === 'string' ? __filename : import.meta.url)(
    '@anthropic-ai/claude-agent-sdk',
  )
}
