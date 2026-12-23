import { describe, expect, test } from 'bun:test'

import { contractClient } from '#cloud-tests/helpers/contract'
import { createMemoryObjectStore } from '#cloud-tests/helpers/objects'
import { grantByInvitation, seedSharing } from '#cloud-tests/helpers/sharing'
import {
  createBetterAuthAdapter,
  createCloudApp,
  createDocumentSharingService,
  DocumentForbiddenError,
  DocumentNotFoundError,
  parseCloudServerConfig,
  type CloudServices,
  type DocumentAccessChange
} from '#cloud/server'

const carol = { userId: 'carol', email: 'carol@example.com' }

async function seed() {
  const context = await seedSharing()
  const { database } = context.runtime
  const told: DocumentAccessChange[] = []
  const onAccessChanged = (change: DocumentAccessChange) => told.push(change)
  await grantByInvitation(context, carol, 'edit')
  return {
    ...context,
    told,
    onAccessChanged,
    sharing: createDocumentSharingService(database, { onAccessChanged }),
    async epoch() {
      const document = await database
        .selectFrom('document')
        .select('collaborationEpoch')
        .where('id', '=', context.documentId)
        .executeTakeFirstOrThrow()
      return document.collaborationEpoch
    }
  }
}

describe('a change of who may open a document', () => {
  test('tells the relay whose, and leaves everyone’s room where it is', async () => {
    const { runtime, documentId, sharing, told, epoch } = await seed()
    try {
      const documentIds = [documentId]
      await sharing.putGrant('owner', documentId, carol.userId, { permission: 'view' })
      await sharing.revokeGrant('owner', documentId, carol.userId)
      expect(told.splice(0)).toEqual([
        { documentIds, of: { userId: carol.userId } },
        { documentIds, of: { userId: carol.userId } }
      ])

      const { share } = await sharing.createShare('owner', documentId, { permission: 'edit' })
      expect(told).toEqual([])
      await sharing.updateShare('owner', documentId, share.id, { permission: 'view' })
      await sharing.rotateShare('owner', documentId, share.id)
      await sharing.revokeShare('owner', documentId, share.id)
      expect(told).toEqual([
        { documentIds, of: { shareId: share.id } },
        { documentIds, of: { shareId: share.id } },
        { documentIds, of: { shareId: share.id } }
      ])
      expect(await epoch()).toBe(0)
    } finally {
      await runtime.close()
    }
  })

  test('tells the relay when an invitation to view takes the place of a grant to edit', async () => {
    const context = await seed()
    const { runtime, documentId, sharing, told } = context
    try {
      await grantByInvitation(context, carol, 'view')
      const grants = await sharing.listGrants('owner', documentId)
      expect(grants.map(({ userId, permission }) => [userId, permission])).toEqual([
        [carol.userId, 'view']
      ])
      expect(told).toEqual([{ documentIds: [documentId], of: { userId: carol.userId } }])
    } finally {
      await runtime.close()
    }
  })

  test('tells nobody of one that was refused', async () => {
    const { runtime, documentId, sharing, told } = await seed()
    try {
      const { share } = await sharing.createShare('owner', documentId, { permission: 'edit' })
      await expect(sharing.revokeGrant('viewer', documentId, carol.userId)).rejects.toBeInstanceOf(
        DocumentForbiddenError
      )
      await expect(sharing.revokeGrant('owner', documentId, 'nobody')).rejects.toBeInstanceOf(
        DocumentNotFoundError
      )
      await expect(sharing.revokeShare('viewer', documentId, share.id)).rejects.toBeInstanceOf(
        DocumentForbiddenError
      )
      await expect(
        sharing.rotateShare('owner', documentId, crypto.randomUUID())
      ).rejects.toBeInstanceOf(DocumentNotFoundError)
      expect(told).toEqual([])
    } finally {
      await runtime.close()
    }
  })

  test('moves peer-to-peer rooms on instead, whose keys nobody can take back', async () => {
    const context = await seed()
    const { runtime, documentId, told, epoch, onAccessChanged } = context
    const config = parseCloudServerConfig({
      deployment: 'self-hosted',
      publicURL: 'http://localhost:8787',
      databaseURL: 'postgresql://test:test@localhost/test',
      authSecret: 'integration-test-secret-at-least-32-characters',
      s3Endpoint: 'http://localhost:9000',
      s3Region: 'us-east-1',
      s3Bucket: 'openpencil',
      s3AccessKeyId: 'openpencil',
      s3SecretAccessKey: 'openpencil-secret'
    })
    const api = (relay: Pick<CloudServices, 'relayURL'>) =>
      contractClient(
        createCloudApp({
          config,
          database: runtime.database,
          auth: createBetterAuthAdapter(config, runtime.database),
          objects: createMemoryObjectStore().store,
          resolveSession: async () => ({
            userId: 'owner',
            email: 'owner@example.com',
            name: 'Owner'
          }),
          onDocumentAccessChanged: onAccessChanged,
          ...relay
        })
      )
    try {
      const params = { documentId, userId: carol.userId }
      await api({ relayURL: 'wss://cloud.example.com/relay' }).sharing.revokeGrant({ params })
      expect(told).toEqual([{ documentIds: [documentId], of: { userId: carol.userId } }])
      expect(await epoch()).toBe(0)

      await grantByInvitation(context, carol, 'edit')
      // Accepting the invitation told the relay as well.
      told.length = 0
      await api({}).sharing.revokeGrant({ params })
      expect(told).toEqual([])
      expect(await epoch()).toBe(1)
    } finally {
      await runtime.close()
    }
  })
})
