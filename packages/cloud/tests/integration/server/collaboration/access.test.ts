import { describe, expect, test } from 'bun:test'

import { createMemoryObjectStore } from '#cloud-tests/helpers/objects'
import {
  connectTestClient,
  textUpdate,
  until,
  type TestRelayClient
} from '#cloud-tests/helpers/relay'
import {
  assignOwnerUser,
  CLOUD_FEATURE_KEYS,
  grantByInvitation,
  seedSharing
} from '#cloud-tests/helpers/sharing'
import { RELAY_CLOSE, type CollaborationTicket } from '#cloud/contract'
import {
  createCollaborationRelay,
  createCollaborationStateStore,
  createCollaborationTicketService,
  createDefaultCloudPolicy,
  createDocumentSharingService,
  DocumentNotFoundError,
  DocumentShareInvalidError,
  EntitlementOpenFeatureProvider,
  relayDocumentLookups,
  StaticEntitlementSource,
  type DocumentAccessChange
} from '#cloud/server'
import { createWorkspaceMemberService } from '#cloud/server/workspaces'

import { COLLAB_ACTIONS } from '@open-pencil/collab'

const authSecret = 'collaboration-test-secret-at-least-32-characters'
const person = (userId: string) => ({ userId, name: userId, email: `${userId}@example.com` })

/** A document with its relay, told of each change of access as a server's runtime tells it. */
async function seed({ guestsEdit = true }: { guestsEdit?: boolean } = {}) {
  const context = await seedSharing()
  const { database } = context.runtime
  const policy = createDefaultCloudPolicy(
    new EntitlementOpenFeatureProvider(
      new StaticEntitlementSource({
        [CLOUD_FEATURE_KEYS.links]: true,
        [CLOUD_FEATURE_KEYS.collaboration]: true,
        [CLOUD_FEATURE_KEYS.guestPresence]: true,
        [CLOUD_FEATURE_KEYS.guestView]: true,
        [CLOUD_FEATURE_KEYS.guestEdit]: guestsEdit
      })
    )
  )
  const relay = createCollaborationRelay({
    authSecret,
    store: createCollaborationStateStore(database, createMemoryObjectStore().store),
    maximumMessageBytes: 1_048_576,
    maximumConnectionsPerRoom: 100,
    persistDelayMs: 0,
    ...relayDocumentLookups(database, policy, 'self-hosted')
  })
  let telling: Promise<void> = Promise.resolve()
  const onAccessChanged = (change: DocumentAccessChange) => {
    telling = relay.accessChanged(change)
  }
  const sharing = createDocumentSharingService(database, { policy, onAccessChanged })
  const tickets = createCollaborationTicketService({
    database,
    sharing,
    authSecret,
    policy,
    relayURL: 'wss://cloud.example.com/relay'
  })
  const { documentId } = context
  await grantByInvitation(context, person('carol'), 'edit')

  async function enter(ticket: CollaborationTicket) {
    const client = connectTestClient((socket) => relay.connect(socket))
    client.send({ type: 'auth', token: ticket.token })
    await until(() => client.peerId() !== undefined || client.closed !== null)
    return client
  }
  return {
    ...context,
    sharing,
    members: createWorkspaceMemberService(database, {
      publicURL: 'http://localhost:8787',
      onAccessChanged
    }),
    enter,
    ticketFor: (userId: string) => tickets.issueUserTicket(person(userId), documentId),
    ticketByLink: (link: { id: string; secret: string }, userId?: string) =>
      tickets.issueShareTicket(
        link.id,
        { secret: link.secret, guestId: 'visitor-0123456789', guestName: 'Visitor' },
        userId === undefined ? undefined : person(userId)
      ),
    async link(permission: 'view' | 'edit' = 'edit') {
      const { share, secret } = await sharing.createShare('owner', documentId, { permission })
      return { id: share.id, secret }
    },
    /** Once the relay has dealt with the last change it was told of. */
    dealtWith: () => telling,
    async close() {
      await relay.close()
      await context.runtime.close()
    }
  }
}

const draws = (client: TestRelayClient) =>
  client.send({
    type: 'message',
    namespace: COLLAB_ACTIONS.yjsUpdate,
    target: null,
    payload: textUpdate('drawn')
  })
const edits = (client: TestRelayClient) => client.messages(COLLAB_ACTIONS.yjsUpdate).length

describe('people whose access to a design is taken back', () => {
  test('leave its room at once and stay out, while the others go on in it', async () => {
    const context = await seed()
    try {
      const before = await context.ticketFor('carol')
      const [owner, viewer, carol] = [
        await context.enter(await context.ticketFor('owner')),
        await context.enter(await context.ticketFor('viewer')),
        await context.enter(before)
      ]
      await context.sharing.revokeGrant('owner', context.documentId, 'carol')
      await context.dealtWith()
      expect(carol.closed?.code).toBe(RELAY_CLOSE.unauthorized)
      expect((await context.enter(before)).closed?.code).toBe(RELAY_CLOSE.unauthorized)
      await expect(context.ticketFor('carol')).rejects.toBeInstanceOf(DocumentNotFoundError)

      draws(owner)
      expect(edits(viewer)).toBe(1)
      // Whoever comes now comes to the room the others never left.
      const later = await context.enter(await context.ticketFor('viewer'))
      expect(later.frames[0]).toMatchObject({ type: 'welcome' })
      expect([...(later.frames[0]?.type === 'welcome' ? later.frames[0].peers : [])]).toContain(
        owner.peerId() ?? ''
      )
    } finally {
      await context.close()
    }
  })

  test('leave every design of a workspace they are removed from', async () => {
    const context = await seed()
    try {
      const { workspaceId } = await context.runtime.database
        .selectFrom('document')
        .select('workspaceId')
        .where('id', '=', context.documentId)
        .executeTakeFirstOrThrow()
      const [owner, viewer] = [
        await context.enter(await context.ticketFor('owner')),
        await context.enter(await context.ticketFor('viewer'))
      ]
      await context.members.updateRole('owner', workspaceId, 'viewer', 'editor')
      await context.dealtWith()
      const editor = await context.enter(await context.ticketFor('viewer'))
      await context.members.updateRole('owner', workspaceId, 'viewer', 'viewer')
      await context.dealtWith()
      // Lowered to viewing, a tab that could edit comes back with what it may do now.
      expect([viewer.closed, editor.closed?.code]).toEqual([null, RELAY_CLOSE.expired])

      await context.members.remove('owner', workspaceId, 'viewer')
      await context.dealtWith()
      expect(viewer.closed?.code).toBe(RELAY_CLOSE.unauthorized)
      expect(owner.closed).toBeNull()
    } finally {
      await context.close()
    }
  })

  test('who came by a link leave once it is revoked or renewed, and members stay', async () => {
    const context = await seed()
    try {
      const link = await context.link()
      const old = await context.ticketByLink(link)
      const [owner, visitor, signedIn] = [
        await context.enter(await context.ticketFor('owner')),
        await context.enter(old),
        // Someone with an account follows links as themselves.
        await context.enter(await context.ticketByLink(link, 'dan'))
      ]
      const renewed = await context.sharing.rotateShare('owner', context.documentId, link.id)
      await context.dealtWith()
      expect([visitor.closed?.code, signedIn.closed?.code]).toEqual([
        RELAY_CLOSE.unauthorized,
        RELAY_CLOSE.unauthorized
      ])
      expect((await context.enter(old)).closed?.code).toBe(RELAY_CLOSE.unauthorized)

      const back = await context.enter(
        await context.ticketByLink({ id: link.id, secret: renewed.secret })
      )
      expect(back.closed).toBeNull()
      await context.sharing.revokeShare('owner', context.documentId, link.id)
      await context.dealtWith()
      expect(back.closed?.code).toBe(RELAY_CLOSE.unauthorized)
      expect(owner.closed).toBeNull()
      await expect(
        context.ticketByLink({ id: link.id, secret: renewed.secret })
      ).rejects.toBeInstanceOf(DocumentShareInvalidError)
    } finally {
      await context.close()
    }
  })

  test('edit no more once the link they came by only shows the design', async () => {
    const context = await seed()
    try {
      const link = await context.link('edit')
      const before = await context.ticketByLink(link)
      const [owner, visitor] = [
        await context.enter(await context.ticketFor('owner')),
        await context.enter(before)
      ]
      await context.sharing.updateShare('owner', context.documentId, link.id, {
        permission: 'view'
      })
      await context.dealtWith()
      expect(visitor.closed?.code).toBe(RELAY_CLOSE.expired)
      expect((await context.enter(before)).closed?.code).toBe(RELAY_CLOSE.expired)

      const back = await context.enter(await context.ticketByLink(link))
      draws(back)
      expect(back.closed).toBeNull()
      expect(edits(owner)).toBe(0)
    } finally {
      await context.close()
    }
  })
})

describe('what the relay is told someone may do', () => {
  test('is what a fresh ticket would say, however they came', async () => {
    const context = await seed({ guestsEdit: false })
    try {
      const link = await context.link('edit')
      const issued = [
        await context.ticketFor('owner'),
        await context.ticketFor('viewer'),
        await context.ticketFor('carol'),
        // Guests only view here, though the link lets people with an account edit.
        await context.ticketByLink(link),
        await context.ticketByLink(link, 'dan')
      ]
      expect(issued.map(({ permission }) => permission)).toEqual([
        'edit',
        'view',
        'edit',
        'view',
        'edit'
      ])
      for (const ticket of issued) expect((await context.enter(ticket)).closed).toBeNull()
    } finally {
      await context.close()
    }
  })

  test('is nothing once a link ran out, its maker is banned, or the person is', async () => {
    const context = await seed()
    const { database } = context.runtime
    try {
      const [ownerId, benId] = [crypto.randomUUID(), crypto.randomUUID()]
      const link = await context.link()
      const visitor = await context.ticketByLink(link)
      const runsOut = (expiresAt: Date | null) =>
        database.updateTable('documentShare').set({ expiresAt }).where('id', '=', link.id).execute()
      await runsOut(new Date(Date.now() - 60_000))
      expect((await context.enter(visitor)).closed?.code).toBe(RELAY_CLOSE.unauthorized)
      await runsOut(null)
      expect((await context.enter(visitor)).closed).toBeNull()

      await database
        .insertInto('user')
        .values({ id: benId, name: 'Ben', email: 'ben@example.com', emailVerified: true })
        .execute()
      await grantByInvitation(context, { userId: benId, email: 'ben@example.com' }, 'edit')
      await assignOwnerUser(context, { id: ownerId, name: 'Ada', email: 'ada@example.com' })
      const byAda = await context.sharing.createShare(ownerId, context.documentId, {
        permission: 'view'
      })
      const adasVisitor = await context.ticketByLink({
        id: byAda.share.id,
        secret: byAda.secret
      })
      const [ada, ben] = [await context.ticketFor(ownerId), await context.ticketFor(benId)]
      await database.updateTable('user').set({ banned: true }).where('id', '=', ownerId).execute()
      expect((await context.enter(adasVisitor)).closed?.code).toBe(RELAY_CLOSE.unauthorized)
      expect((await context.enter(ada)).closed?.code).toBe(RELAY_CLOSE.unauthorized)
      expect((await context.enter(ben)).closed).toBeNull()
    } finally {
      await context.close()
    }
  })
})
