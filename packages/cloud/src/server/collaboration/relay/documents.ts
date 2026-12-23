import { anyBanned, type CloudDatabase } from '#cloud/server/db'
import { resolveDocumentAccess } from '#cloud/server/documents/access'
import { CLOUD_FEATURE_KEYS } from '#cloud/server/policy/keys'
import type { CloudPolicy } from '#cloud/server/policy/policy'
import { workspacePolicyContext } from '#cloud/server/policy/workspace'
import { createShareAccess } from '#cloud/server/sharing/capabilities/access'
import type { Kysely } from 'kysely'

import type { CollaborationRelayOptions } from './options'

/**
 * The relay's lookups of a document: its participant limit under `policy`, none while it is taken
 * down, its epoch, and what someone may do in it, by the rules their next ticket is issued by.
 */
export function relayDocumentLookups(
  database: Kysely<CloudDatabase>,
  policy: CloudPolicy,
  deploymentMode: 'official' | 'self-hosted'
): Pick<
  CollaborationRelayOptions,
  'maximumParticipants' | 'currentRoomEpoch' | 'currentPermission'
> {
  const links = createShareAccess(database, { policy, deploymentMode })
  return {
    async maximumParticipants(documentId) {
      // A taken-down document's room takes nobody, even with a ticket issued before.
      const open = await database
        .selectFrom('document')
        .select('id')
        .where('id', '=', documentId)
        .where('disabledAt', 'is', null)
        .executeTakeFirst()
      if (!open) return 0
      const context = await workspacePolicyContext(database, { documentId }, { deploymentMode })
      if (!context) return 0
      const limit = await policy.number(CLOUD_FEATURE_KEYS.maximumParticipants, -1, context)
      return limit < 0 ? null : limit
    },
    async currentRoomEpoch(documentId) {
      const document = await database
        .selectFrom('document')
        .select('collaborationEpoch')
        .where('id', '=', documentId)
        .executeTakeFirst()
      return document?.collaborationEpoch ?? null
    },
    async currentPermission({ documentId, principal, share }) {
      const userId = principal.kind === 'user' ? principal.userId : null
      if (userId !== null && (await anyBanned(database, [userId]))) return null
      if (share) return links.sharePermission(share, userId === null)
      if (userId === null) return null
      return (await resolveDocumentAccess(database, userId, documentId))?.permission ?? null
    }
  }
}
