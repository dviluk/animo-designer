import type { DocumentPermission } from '#cloud/contract'
import { anyBanned, type CloudDatabase } from '#cloud/server/db'
import { CLOUD_FEATURE_KEYS } from '#cloud/server/policy/keys'
import type { CloudPolicy } from '#cloud/server/policy/policy'
import { workspacePolicyContext } from '#cloud/server/policy/workspace'
import type { Kysely } from 'kysely'

export type ShareAccessOptions = {
  policy?: CloudPolicy
  deploymentMode?: 'official' | 'self-hosted'
}

/** What a link opens now, for whoever follows it and for whoever came by it. */
export function createShareAccess(database: Kysely<CloudDatabase>, options: ShareAccessOptions) {
  /**
   * The link while it opens its document. It stops while whoever made it, or made its document, is
   * banned, so what a banned person put up is no longer public.
   */
  async function liveShare(shareId: string) {
    const row = await database
      .selectFrom('documentShare')
      .innerJoin('document', 'document.id', 'documentShare.documentId')
      .select([
        'documentShare.id',
        'documentShare.documentId',
        'documentShare.permission',
        'documentShare.secretHash',
        'documentShare.roomEpoch',
        'documentShare.expiresAt',
        'documentShare.createdBy as linkMaker',
        'document.createdBy as documentMaker'
      ])
      .where('documentShare.id', '=', shareId)
      .where('documentShare.revokedAt', 'is', null)
      .where('document.deletedAt', 'is', null)
      // A document an administrator took down opens for nobody.
      .where('document.disabledAt', 'is', null)
      .executeTakeFirst()
    if (
      !row ||
      (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) ||
      (await anyBanned(database, [row.linkMaker, row.documentMaker]))
    ) {
      return undefined
    }
    return row
  }

  /**
   * What a guest may do through a link: edit only where guests may edit, otherwise view where
   * guests may view, so an edit link still shows the document to someone not signed in. `null`
   * means the guest signs in first. Without a policy, guests get the link's own permission.
   */
  async function guestPermission(
    documentId: string,
    linkPermission: DocumentPermission
  ): Promise<DocumentPermission | null> {
    const policy = options.policy
    if (!policy) return linkPermission
    // A workspace takes its owner's plan.
    const context = await workspacePolicyContext(
      database,
      { documentId },
      { deploymentMode: options.deploymentMode ?? 'self-hosted' }
    )
    if (!context) return null
    if (
      linkPermission === 'edit' &&
      (await policy.boolean(CLOUD_FEATURE_KEYS.guestEdit, false, context))
    ) {
      return 'edit'
    }
    return (await policy.boolean(CLOUD_FEATURE_KEYS.guestView, false, context)) ? 'view' : null
  }

  return {
    liveShare,
    guestPermission,

    /**
     * What someone who came by a link may do now, by the rules it is followed by; null once the link
     * no longer opens its document, or has another secret than the one they had.
     */
    async sharePermission(
      { id, secretHash }: { id: string; secretHash: string },
      isGuest: boolean
    ): Promise<DocumentPermission | null> {
      const row = await liveShare(id)
      if (row?.secretHash !== secretHash) return null
      return isGuest ? guestPermission(row.documentId, row.permission) : row.permission
    }
  }
}
