import { and, eq } from 'drizzle-orm'

import type { ConversationRepositoryHost } from './context.js'

import {
  conversationInputBatches,
  conversationMessages,
  conversationRunSourceRefs,
} from '../schema/index.js'
import { quotedSource } from './handoff-source-queries.js'

function parseStoredDocumentList(raw: string | null | undefined): unknown[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function mergeStoredDocumentEntries(
  existing: readonly unknown[],
  incoming: readonly unknown[],
): string {
  const seenIds = new Set<string>()
  const merged: unknown[] = []
  for (const entry of [...existing, ...incoming]) {
    if (!entry || typeof entry !== 'object') continue
    const source: unknown = Reflect.get(entry, 'source')
    const id = source && typeof source === 'object' ? Reflect.get(source, 'id') : undefined
    if (typeof id === 'string') {
      if (seenIds.has(id)) continue
      seenIds.add(id)
    }
    merged.push(entry)
  }
  return JSON.stringify(merged)
}

/**
 * Ensures delegated specialist and resumed Lead runs hold a complete frozen batch grant
 * (including `user_information` and sealed message documents) for their shared `rootUserMessageId`
 * whenever that user message created an input batch, even if the persistent role synced past it.
 */
export function ensureRootUserBatchGrantTx(
  host: ConversationRepositoryHost,
  transaction: ConversationRepositoryHost['database'],
  runId: string,
  sessionId: string,
  rootUserMessageId: string,
): void {
  const rootBatch = host.inputBatchForMessage(sessionId, rootUserMessageId)
  if (!rootBatch) return
  const existing = transaction
    .select({
      batchId: conversationRunSourceRefs.batchId,
      documentsJson: conversationRunSourceRefs.documentsJson,
      sourceRevision: conversationRunSourceRefs.sourceRevision,
    })
    .from(conversationRunSourceRefs)
    .where(
      and(
        eq(conversationRunSourceRefs.runId, runId),
        eq(conversationRunSourceRefs.sourceMessageId, rootUserMessageId),
      ),
    )
    .get()
  const rootMessage = transaction
    .select({
      contentRevision: conversationMessages.contentRevision,
      runId: conversationMessages.runId,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, rootUserMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  if (!rootMessage) return

  let quotedDocs: unknown[] = []
  let sourceRevision = existing?.sourceRevision ?? rootMessage.contentRevision
  let batchId = rootBatch.id
  if (rootMessage.runId) {
    const quoted = quotedSource(host, sessionId, rootUserMessageId)
    quotedDocs = parseStoredDocumentList(quoted.documentsJson)
    sourceRevision = quoted.sourceRevision
    batchId = quoted.batchId ?? rootBatch.id
  } else {
    const batchRow = transaction
      .select({
        bodyDocumentJson: conversationInputBatches.bodyDocumentJson,
        userInformationDocumentJson: conversationInputBatches.userInformationDocumentJson,
      })
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.id, rootBatch.id))
      .get()
    if (batchRow?.bodyDocumentJson) {
      quotedDocs.push({ key: 'message', source: JSON.parse(batchRow.bodyDocumentJson) })
    }
    if (batchRow?.userInformationDocumentJson) {
      quotedDocs.push({
        key: 'user_information',
        source: JSON.parse(batchRow.userInformationDocumentJson),
      })
    }
  }

  const mergedDocumentsJson = mergeStoredDocumentEntries(
    parseStoredDocumentList(existing?.documentsJson),
    quotedDocs,
  )
  if (existing?.batchId === batchId && existing.documentsJson === mergedDocumentsJson) return
  transaction
    .insert(conversationRunSourceRefs)
    .values({
      runId,
      sourceMessageId: rootUserMessageId,
      sourceRevision,
      batchId,
      documentsJson: mergedDocumentsJson,
    })
    .onConflictDoUpdate({
      target: [conversationRunSourceRefs.runId, conversationRunSourceRefs.sourceMessageId],
      set: { batchId, documentsJson: mergedDocumentsJson },
    })
    .run()
}
