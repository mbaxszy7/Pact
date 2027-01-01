import { zhHansConversationCatalog } from './catalogs/zh-Hans/conversation.js'
import { zhHansFoundationCatalog } from './catalogs/zh-Hans/foundation.js'
import { zhHansSettingsShellCatalog } from './catalogs/zh-Hans/settings-shell.js'
import { zhHansShortcutsCatalog } from './catalogs/zh-Hans/shortcuts.js'
import { zhHansWorkspaceCatalog } from './catalogs/zh-Hans/workspace.js'

export const zhHansRendererCatalog = {
  ...zhHansFoundationCatalog,
  ...zhHansSettingsShellCatalog,
  ...zhHansShortcutsCatalog,
  ...zhHansWorkspaceCatalog,
  ...zhHansConversationCatalog,
} as const
