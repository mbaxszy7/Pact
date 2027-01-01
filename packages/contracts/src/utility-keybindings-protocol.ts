import { z } from 'zod'

import { rpcResultSchema, type RpcResult } from './ipc-and-health.js'
import {
  keybindingsSettingsSchema,
  keybindingsSettingsUpdateSchema,
  type KeybindingsSettings,
  type KeybindingsSettingsUpdate,
  type OpenSettingsRequest,
} from './keybindings.js'

const requestId = z.string().uuid()
const result = rpcResultSchema(keybindingsSettingsSchema)

export const keybindingsRequests = [
  z.strictObject({ type: z.literal('keybindings.get.request'), requestId }),
  z.strictObject({
    type: z.literal('keybindings.update.request'),
    requestId,
    input: keybindingsSettingsUpdateSchema,
  }),
] as const

export const keybindingsResponses = [
  z.strictObject({ type: z.literal('keybindings.get.response'), requestId, result }),
  z.strictObject({ type: z.literal('keybindings.update.response'), requestId, result }),
] as const

export interface KeybindingsBridge {
  getKeybindingsSettings?(): Promise<RpcResult<KeybindingsSettings>>
  updateKeybindingsSettings?(
    input: KeybindingsSettingsUpdate,
  ): Promise<RpcResult<KeybindingsSettings>>
  onKeybindingsSettingsChanged?(listener: (settings: KeybindingsSettings) => void): () => void
  onOpenSettingsRequested?(listener: (request: OpenSettingsRequest) => void): () => void
}
