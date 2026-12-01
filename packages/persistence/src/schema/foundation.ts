import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const pactSchemaMeta = sqliteTable('pact_schema_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

export const appearanceSettings = sqliteTable('appearance_settings', {
  id: integer('id').primaryKey(),
  theme: text('theme', { enum: ['system', 'light', 'dark'] }).notNull(),
  windowMaterial: text('window_material', { enum: ['system', 'solid', 'translucent'] }).notNull(),
  materialOpacity: integer('material_opacity').notNull(),
  revision: integer('revision').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const schedulingSettings = sqliteTable('scheduling_settings', {
  id: integer('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  showIndicator: integer('show_indicator', { mode: 'boolean' }).notNull().default(true),
  revision: integer('revision').notNull().default(0),
  configurationGeneration: integer('configuration_generation').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
})

/** Encrypted-at-rest singleton; the plaintext key never enters this table. */

export const relayCredentials = sqliteTable('relay_credentials', {
  id: integer('id').primaryKey(),
  ciphertext: text('ciphertext'),
  revision: integer('revision').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
})

/** Durable credential mutation receipts; requestFingerprint is a ciphertext-identity hash, never key material. */

export const relayCredentialReceipts = sqliteTable('relay_credential_receipts', {
  nonce: text('nonce').primaryKey(),
  operation: text('operation', { enum: ['save', 'remove'] }).notNull(),
  expectedRevision: integer('expected_revision').notNull(),
  revision: integer('revision').notNull(),
  configured: integer('configured', { mode: 'boolean' }).notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  createdAt: text('created_at').notNull(),
})

export const appUpdateSettings = sqliteTable('app_update_settings', {
  id: integer('id').primaryKey(),
  autoCheck: integer('auto_check', { mode: 'boolean' }).notNull().default(true),
  revision: integer('revision').notNull().default(0),
  releaseVersion: text('release_version'),
  releasePublishedAt: text('release_published_at'),
  releaseUrl: text('release_url'),
  checkedAt: text('checked_at'),
  retryAt: text('retry_at'),
})

export const appUpdateNotices = sqliteTable('app_update_notices', {
  version: text('version').primaryKey(),
  notifiedAt: text('notified_at').notNull(),
})

export const appSetupState = sqliteTable('app_setup_state', {
  id: integer('id').primaryKey(),
  completedAt: text('completed_at'),
})

export const runtimeCliPaths = sqliteTable('runtime_cli_paths', {
  agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).primaryKey(),
  executablePath: text('executable_path').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const defaultSessionSettings = sqliteTable('default_session_settings', {
  id: integer('id').primaryKey(),
  primaryAgentId: text('primary_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
  secondaryAgentId: text('secondary_agent_id', { enum: ['claude', 'codex', 'agy'] })
    .notNull()
    .default('claude'),
  claudeModel: text('claude_model'),
  claudeEffort: text('claude_effort'),
  claudeSpeed: text('claude_speed', { enum: ['native', 'standard', 'fast'] })
    .notNull()
    .default('native'),
  codexModel: text('codex_model'),
  codexEffort: text('codex_effort'),
  codexSpeed: text('codex_speed', { enum: ['native', 'standard', 'fast'] })
    .notNull()
    .default('native'),
  agyModel: text('agy_model'),
  agyEffort: text('agy_effort'),
  agySpeed: text('agy_speed', { enum: ['native', 'standard', 'fast'] })
    .notNull()
    .default('native'),
  maxDiscussionRounds: integer('max_discussion_rounds').notNull(),
  runningMessagePolicy: text('running_message_policy', {
    enum: ['immediate_safe_point', 'next_round'],
  }).notNull(),
  maxReviewCycles: integer('max_review_cycles').notNull(),
  maxRepairAttempts: integer('max_repair_attempts').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const sessionCatalogRevisions = sqliteTable('session_catalog_revisions', {
  id: integer('id').primaryKey(),
  revision: integer('revision').notNull(),
})

export const nativePresenceMetadata = sqliteTable('native_presence_metadata', {
  id: integer('id').primaryKey(),
  openingOrdinal: integer('opening_ordinal').notNull().default(0),
  attentionTotal: integer('attention_total').notNull().default(0),
  initialized: integer('initialized', { mode: 'boolean' }).notNull().default(false),
})

export const conversationImageAssets = sqliteTable(
  'conversation_image_assets',
  {
    pendingReceiptId: text('pending_receipt_id'),
    id: text('id').primaryKey(),
    ownerKey: text('owner_key').notNull(),
    ownerSessionId: text('owner_session_id').notNull(),
    name: text('name').notNull(),
    bytes: integer('bytes').notNull().default(0),
    ready: integer('ready', { mode: 'boolean' }).notNull().default(false),
    committed: integer('committed', { mode: 'boolean' }).notNull().default(false),
    mediaType: text('media_type', { enum: ['image/png', 'image/jpeg', 'image/webp'] }),
    width: integer('width'),
    height: integer('height'),
    sha256: text('sha256'),
    thumbnailBytes: integer('thumbnail_bytes').notNull().default(0),
    storageObjectId: text('storage_object_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('conversation_image_assets_owner_temp_idx')
      .on(t.ownerKey)
      .where(sql`${t.committed} = 0`),
    index('conversation_image_assets_temp_idx')
      .on(t.updatedAt)
      .where(sql`${t.committed} = 0`),
    index('conversation_image_assets_storage_object_idx').on(t.storageObjectId),
  ],
)
