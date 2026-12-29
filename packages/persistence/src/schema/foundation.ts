import { sql } from 'drizzle-orm'
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const pactSchemaMeta = sqliteTable('pact_schema_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

export const appearanceSettings = sqliteTable('appearance_settings', {
  id: integer('id').primaryKey(),
  theme: text('theme', { enum: ['system', 'light', 'dark'] }).notNull(),
  windowMaterial: text('window_material', { enum: ['system', 'solid', 'translucent'] }).notNull(),
  materialOpacity: integer('material_opacity').notNull(),
  textSize: text('text_size', { enum: ['small', 'default', 'large', 'xl'] })
    .notNull()
    .default('default'),
  conversationWidth: text('conversation_width', { enum: ['standard', 'wide'] })
    .notNull()
    .default('standard'),
  revision: integer('revision').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const appLocaleSettings = sqliteTable(
  'app_locale_settings',
  {
    id: integer('id').primaryKey(),
    preference: text('preference').notNull().default('system'),
    revision: integer('revision').notNull().default(0),
    updatedAt: text('updated_at').notNull(),
  },
  () => [
    check('app_locale_settings_singleton_check', sql.raw('id = 1')),
    check(
      'app_locale_settings_preference_check',
      sql.raw("preference = 'system' OR (length(preference) BETWEEN 2 AND 35)"),
    ),
    check('app_locale_settings_revision_check', sql.raw('revision >= 0')),
  ],
)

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

export const runtimeCliPreferences = sqliteTable(
  'runtime_cli_preferences',
  {
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).primaryKey(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    updatedAt: text('updated_at').notNull(),
  },
  () => [
    check('runtime_cli_preferences_agent_check', sql.raw("agent_id IN ('claude', 'codex', 'agy')")),
    check('runtime_cli_preferences_enabled_check', sql.raw('enabled IN (0, 1)')),
  ],
)

export const runtimeCliReadinessCache = sqliteTable(
  'runtime_cli_readiness_cache',
  {
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).primaryKey(),
    state: text('state', {
      enum: [
        'ready',
        'missing',
        'unsupported_version',
        'authentication_required',
        'startup_failed',
        'cannot_verify',
      ],
    }).notNull(),
    executablePath: text('executable_path'),
    version: text('version'),
    agentInfoVersion: text('agent_info_version'),
    acpVersion: text('acp_version'),
    fingerprintJson: text('fingerprint_json'),
    detailCode: text('detail_code'),
    detailParamsJson: text('detail_params_json'),
    checkedAt: text('checked_at').notNull(),
  },
  () => [
    check(
      'runtime_cli_readiness_cache_agent_check',
      sql.raw("agent_id IN ('claude', 'codex', 'agy')"),
    ),
    check(
      'runtime_cli_readiness_cache_state_check',
      sql.raw(
        "state IN ('ready', 'missing', 'unsupported_version', 'authentication_required', 'startup_failed', 'cannot_verify')",
      ),
    ),
  ],
)

export const defaultSessionSettings = sqliteTable(
  'default_session_settings',
  {
    id: integer('id').primaryKey(),
    leadAgentId: text('lead_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    leadModel: text('lead_model'),
    leadEffort: text('lead_effort'),
    leadSpeed: text('lead_speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    leadCapability: text('lead_capability', { enum: ['read_only', 'write'] })
      .notNull()
      .default('write'),
    leadInstructions: text('lead_instructions').notNull().default(''),
    pinnedSkillsJson: text('pinned_skills_json').notNull().default('[]'),
    permissionMode: text('permission_mode', { enum: ['native', 'ask', 'auto', 'full'] }),
    runningMessagePolicy: text('running_message_policy', {
      enum: ['immediate_safe_point', 'next_round'],
    })
      .notNull()
      .default('next_round'),
    updatedAt: text('updated_at').notNull(),
  },
  () => [
    check(
      'default_session_settings_pinned_skills_len_check',
      sql.raw('octet_length(pinned_skills_json) <= 4096'),
    ),
    check(
      'default_session_settings_lead_agent_check',
      sql.raw("lead_agent_id IN ('claude', 'codex', 'agy')"),
    ),
    check(
      'default_session_settings_lead_speed_check',
      sql.raw("lead_speed IN ('native', 'standard', 'fast')"),
    ),
    check(
      'default_session_settings_lead_capability_check',
      sql.raw("lead_capability IN ('read_only', 'write')"),
    ),
    check(
      'default_session_settings_lead_instructions_len_check',
      sql.raw('octet_length(lead_instructions) <= 16384'),
    ),
    check(
      'default_session_settings_permission_mode_check',
      sql.raw("permission_mode IS NULL OR permission_mode IN ('native', 'ask', 'auto', 'full')"),
    ),
  ],
)

export const defaultRoles = sqliteTable(
  'default_roles',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull().unique(),
    isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
    displayName: text('display_name').notNull(),
    specialty: text('specialty').notNull(),
    capability: text('capability', { enum: ['read_only', 'write'] }).notNull(),
    writeScopeJson: text('write_scope_json'),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    model: text('model'),
    effort: text('effort'),
    speed: text('speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    instructions: text('instructions').notNull().default(''),
    pinnedSkillsJson: text('pinned_skills_json').notNull().default('[]'),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('default_roles_position_idx').on(table.position, table.id),
    check(
      'default_roles_pinned_skills_len_check',
      sql.raw('octet_length(pinned_skills_json) <= 4096'),
    ),
    check('default_roles_is_builtin_check', sql.raw('is_builtin IN (0, 1)')),
    check('default_roles_capability_check', sql.raw("capability IN ('read_only', 'write')")),
    check('default_roles_agent_check', sql.raw("agent_id IN ('claude', 'codex', 'agy')")),
    check('default_roles_speed_check', sql.raw("speed IN ('native', 'standard', 'fast')")),
    check(
      'default_roles_builtin_advisor_check',
      sql.raw(
        "(is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only') OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead')",
      ),
    ),
  ],
)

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
    index('conversation_image_assets_owner_session_id_idx').on(t.ownerSessionId),
    index('conversation_image_assets_pending_receipt_id_idx')
      .on(t.pendingReceiptId)
      .where(sql`pending_receipt_id IS NOT NULL`),

    index('conversation_image_assets_owner_temp_idx')
      .on(t.ownerKey)
      .where(sql`${t.committed} = 0`),
    index('conversation_image_assets_temp_idx')
      .on(t.updatedAt)
      .where(sql`${t.committed} = 0`),
    index('conversation_image_assets_storage_object_idx').on(t.storageObjectId),
  ],
)

export const pactSkillPreferences = sqliteTable(
  'pact_skill_preferences',
  {
    scopeKey: text('scope_key').notNull(),
    name: text('name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    approvedContentHash: text('approved_content_hash'),
    sourceJson: text('source_json'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scopeKey, table.name] }),
    check('pact_skill_preferences_enabled_check', sql.raw('enabled IN (0, 1)')),
    check(
      'pact_skill_preferences_source_check',
      sql.raw('source_json IS NULL OR octet_length(source_json) <= 4096'),
    ),
  ],
)
