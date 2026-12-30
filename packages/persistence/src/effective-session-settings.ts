import { getTableColumns, sql } from 'drizzle-orm'

import { sessionPermissionModeSchema } from '@pact/contracts'

import { sessionSettingsRevisions } from './schema/index.js'

// Even when model/role settings are pinned to a revision, permission for a new
// dispatch belongs to the current root. Drizzle skips decoders for SQL NULL,
// so map a missing owner/revision to an invalid mode that fails validation.
export const effectiveLeadPermissionMode = sql`coalesce((
  SELECT cfg.lead_permission_mode FROM sessions AS subject
  JOIN sessions AS owner ON owner.id = coalesce(subject.parent_session_id, subject.id)
    AND owner.parent_session_id IS NULL
  JOIN session_settings_revisions AS cfg ON cfg.session_id = owner.id
    AND cfg.revision = owner.settings_revision
  WHERE subject.id = session_settings_revisions.session_id
), '')`.mapWith((value) => sessionPermissionModeSchema.parse(value))

export const effectiveSessionSettings = {
  ...getTableColumns(sessionSettingsRevisions),
  leadPermissionMode: effectiveLeadPermissionMode,
}
