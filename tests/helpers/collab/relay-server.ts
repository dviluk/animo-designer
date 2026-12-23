import { createServer } from 'node:http'

import { createCloudRelayJoin } from '@open-pencil/cloud/client'
import { RELAY_PATH, type DocumentPermission } from '@open-pencil/cloud/contract'
import { attachCollaborationRelay, compressSyncReply } from '@open-pencil/cloud/runtime/node'
import {
  createCollaborationRelay,
  signCollaborationTicket,
  type CollaborationStateStore
} from '@open-pencil/cloud/server'

const AUTH_SECRET = 'relay-integration-secret-at-least-32-characters'

/** Each room's snapshot and the updates logged after it, by document and epoch. */
export type SavedRooms = Map<
  string,
  { snapshot: Uint8Array | null; updates: Uint8Array[]; sequence: number }
>

/**
 * A Cloud relay on a loopback port, keeping room state in memory; `close` stops it. With the
 * `rooms` another one saved, it is that relay started again.
 */
export async function startTestRelay(rooms: SavedRooms = new Map()) {
  const saved = (room: { documentId: string; roomEpoch: number }) => {
    const key = `${room.documentId}:${room.roomEpoch}`
    const entry = rooms.get(key) ?? { snapshot: null, updates: [], sequence: 0 }
    rooms.set(key, entry)
    return entry
  }
  const store: CollaborationStateStore = {
    load: async (room) => {
      const { snapshot, updates, sequence } = saved(room)
      return { snapshot, updates: [...updates], sequence }
    },
    append: async (room, sequence, update) => {
      const entry = saved(room)
      entry.updates.push(update)
      entry.sequence = sequence
    },
    compact: async (room, _sequence, state) => {
      const entry = saved(room)
      entry.snapshot = state
      entry.updates = []
    }
  }
  /** What people may do now, by account or link, where it isn't what their ticket says. */
  const access = new Map<string, DocumentPermission | null>()
  const relay = createCollaborationRelay({
    authSecret: AUTH_SECRET,
    store,
    currentPermission: async ({ principal, permission, share }) => {
      const now = access.get(share?.id ?? (principal.kind === 'user' ? principal.userId : ''))
      return now === undefined ? permission : now
    },
    maximumMessageBytes: 1_048_576,
    maximumConnectionsPerRoom: 10,
    persistDelayMs: 0,
    compressSyncReply
  })
  const server = createServer()
  const attached = attachCollaborationRelay(server, relay, 1_048_576)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address')
  const url = `ws://127.0.0.1:${address.port}${RELAY_PATH}`
  /**
   * Someone's tickets for a document's room, as `join` describes them, each one fresh: a new
   * person's, unless `id` names their account, who came by the link `shareId` when it is given.
   */
  function tickets(
    documentId: string,
    name: string,
    permission: DocumentPermission,
    kind: 'guest' | 'user' = 'guest',
    roomEpoch = 0,
    { id = crypto.randomUUID(), shareId }: { id?: string; shareId?: string } = {}
  ) {
    const principal =
      kind === 'user'
        ? {
            kind,
            userId: id,
            name,
            email: `${name.toLowerCase().replaceAll(' ', '.')}@example.com`
          }
        : { kind, guestId: id, name }
    return () =>
      signCollaborationTicket({
        authSecret: AUTH_SECRET,
        documentId,
        principal,
        permission,
        roomEpoch,
        share: shareId === undefined ? undefined : { id: shareId, secretHash: 'hash' },
        relayURL: url
      })
  }
  return {
    url,
    tickets,
    /** Each room the relay saved: its snapshot and the updates logged after it. */
    rooms,
    /** Tells a document's rooms its version history changed, as the server does. */
    announceVersions: (documentId: string) => relay.announceVersions(documentId),
    /** Tells a document's rooms one of its comment threads changed, as the server does. */
    announceComments: (documentId: string, threadId: string) =>
      relay.announceComments(documentId, threadId),
    /** Ends a document's rooms as a restore does. */
    startOver: (documentId: string) => relay.startOver(documentId),
    /**
     * Changes what a person, or whoever came by a link, may do in a document, null for nothing,
     * and tells its rooms so.
     */
    changeAccess(
      documentId: string,
      of: { userId: string } | { shareId: string },
      permission: DocumentPermission | null
    ) {
      access.set('userId' in of ? of.userId : of.shareId, permission)
      return relay.accessChanged({ documentIds: [documentId], of })
    },
    /**
     * Joins a document's room with the given permission, as a guest or a signed-in user, at
     * `roomEpoch`: a restore moves the document to the next epoch's room.
     */
    join: (...person: Parameters<typeof tickets>) =>
      createCloudRelayJoin({ url, ticket: tickets(...person) }),
    async close() {
      await attached.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
  }
}
