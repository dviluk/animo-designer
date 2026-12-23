import type { CloudDatabase } from '#cloud/server/db'
import { resolveDocumentAccess, type DocumentAccessChange } from '#cloud/server/documents/access'
import { DocumentForbiddenError, DocumentNotFoundError } from '#cloud/server/documents/errors'
import type { Kysely } from 'kysely'

export async function requireSharingAccess(
  database: Kysely<CloudDatabase>,
  userId: string,
  documentId: string
): Promise<void> {
  const access = await resolveDocumentAccess(database, userId, documentId)
  if (!access) throw new DocumentNotFoundError()
  if (!access.canManageSharing) throw new DocumentForbiddenError()
}

/** How the services that change who may open a document reach its live room. */
export type AccessChangeOptions = {
  /**
   * Told once a change is stored, for the relay to put out whoever may no longer be there. Without
   * it the document's rooms are peer-to-peer, and taking access back moves the document to a room
   * with another key (`advanceCollaborationEpoch`).
   */
  onAccessChanged?: (change: DocumentAccessChange) => void
}

/**
 * Moves the document to another room, whose key only new tickets carry, as nobody can take back the
 * key of a peer-to-peer room from someone who had it. A relay is told of the change instead, so the
 * others' room goes on.
 */
export async function advanceCollaborationEpoch(
  database: Kysely<CloudDatabase>,
  documentId: string
): Promise<void> {
  await database
    .updateTable('document')
    .set({ collaborationEpoch: (expression) => expression('collaborationEpoch', '+', 1) })
    .where('id', '=', documentId)
    .executeTakeFirst()
}
