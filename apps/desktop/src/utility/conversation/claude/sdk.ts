import { requireClaudeSdk } from './sdk-require.mjs'

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk')

type McpTools = Pick<ClaudeSdk, 'createSdkMcpServer' | 'tool'>

let pending: Promise<ClaudeSdk> | undefined
let loaded: McpTools | undefined

export function loadClaudeSdk(): Promise<ClaudeSdk> {
  return (pending ??= import('@anthropic-ai/claude-agent-sdk').then(
    (sdk) => {
      loaded = sdk
      return sdk
    },
    (error: unknown) => {
      pending = undefined
      throw error
    },
  ))
}

// Direct MCP callers construct the server synchronously. Adapter turns await loadClaudeSdk
// before entering this factory, so both paths use the same module without eager startup work.
export function claudeMcpTools(): McpTools {
  if (loaded) return loaded
  const sdk = requireClaudeSdk()
  if (!isMcpSdk(sdk)) throw new Error('Claude SDK is missing its MCP tools.')
  loaded = sdk
  return sdk
}

function isMcpSdk(sdk: unknown): sdk is McpTools {
  return (
    typeof sdk === 'object' &&
    sdk !== null &&
    typeof Reflect.get(sdk, 'createSdkMcpServer') === 'function' &&
    typeof Reflect.get(sdk, 'tool') === 'function'
  )
}
