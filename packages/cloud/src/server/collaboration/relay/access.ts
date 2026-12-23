import { type DocumentPermission, RELAY_CLOSE } from '#cloud/contract'
import type { DocumentAccessChange } from '#cloud/server/documents/access'

import { cameBy, type RelayAuthorization } from './authorize'
import type { RelayPeer, RelaySocket } from './connection'
import type { CollaborationRelayOptions } from './options'
import type { Room } from './room'

/** How the relay closes on a peer it doesn't let into a room, or puts out of one. */
export type Refusal = { code: number; reason: string }

/** Has the peer come back with a fresh ticket, as an expired one does. */
const CHANGED: Refusal = { code: RELAY_CLOSE.expired, reason: 'Access to the document changed' }

function refusalFor(ticket: DocumentPermission, now: DocumentPermission | null): Refusal | null {
  if (now === null) {
    return { code: RELAY_CLOSE.unauthorized, reason: 'Access to the document was taken back' }
  }
  return ticket === 'edit' && now === 'view' ? CHANGED : null
}

/**
 * Holds a relay's peers to what they may do now, which can be less than their tickets say: whoever
 * may do nothing more is put out, and whoever may only view comes back with a fresh ticket, to look.
 */
export function createPeerAccess({
  currentPermission,
  rooms,
  remember,
  depart,
  report
}: Pick<CollaborationRelayOptions, 'currentPermission'> & {
  rooms: ReadonlyMap<string, Room>
  /** Records the ticket a peer now has. */
  remember: (peer: RelayPeer) => void
  /** Takes a peer out of its room. */
  depart: (peer: RelayPeer) => void
  report: (message: string, error: unknown, ticket: RelayAuthorization) => void
}) {
  /** How many changes the relay was told of: an answer from before the last is asked for again. */
  let changes = 0

  /** Whether the peer is still in its room. */
  const isPresent = (peer: RelayPeer) =>
    rooms.get(peer.authorization.roomId)?.peers.get(peer.id) === peer

  /**
   * Whether the peer's ticket still holds, closing its socket when it lapsed. It is checked when
   * the relay hears from the peer and before it sends the peer anything, never by a timer, so a
   * runtime can set an idle relay aside while sockets stay open.
   */
  function current(peer: RelayPeer): boolean {
    if (Date.now() < peer.authorization.expiresAt) return true
    peer.socket.close(RELAY_CLOSE.expired, 'Collaboration ticket expired')
    return false
  }

  /** Why the ticket no longer holds; null while it does, or where nobody but the ticket can say. */
  async function refusalOf(ticket: RelayAuthorization): Promise<Refusal | null> {
    return currentPermission ? refusalFor(ticket.permission, await currentPermission(ticket)) : null
  }

  /** Puts a peer out at once, whenever its socket gets to close, unless it left meanwhile. */
  function putOut(peer: RelayPeer, { code, reason }: Refusal) {
    if (!isPresent(peer)) return
    peer.socket.close(code, reason)
    depart(peer)
  }

  /** Asks again of a peer whose access changed. While nobody can say, the door asks. */
  async function askAgain(peer: RelayPeer) {
    const ticket = peer.authorization
    const refusal = await refusalOf(ticket).catch((error: unknown) => {
      report('Checking a changed access failed', error, ticket)
      return CHANGED
    })
    if (refusal) putOut(peer, refusal)
  }

  return {
    isPresent,
    current,
    /** The sockets of peers whose tickets still hold. */
    deliverable: (peers: Iterable<RelayPeer>): RelaySocket[] =>
      [...peers].filter(current).map((peer) => peer.socket),
    refusalOf,
    changes: () => changes,

    /**
     * Takes a peer's refreshed ticket as far as its holder may still go. While that can't be told,
     * the peer stays with the ticket it has, until that one expires.
     */
    async refresh(peer: RelayPeer, ticket: RelayAuthorization): Promise<void> {
      let refusal: Refusal | null
      let asked: number
      try {
        do {
          asked = changes
          refusal = await refusalOf(ticket)
        } while (asked !== changes)
      } catch (error) {
        report('Checking a refreshed collaboration ticket failed', error, ticket)
        return
      }
      if (!isPresent(peer)) return
      peer.authorization = ticket
      remember(peer)
      if (refusal) putOut(peer, refusal)
    },

    /** Asks again what those of `peers` whose access `of` names may do now. */
    async changed(peers: RelayPeer[], of: DocumentAccessChange['of']): Promise<void> {
      changes++
      await Promise.all(peers.filter((peer) => cameBy(peer.authorization, of)).map(askAgain))
    }
  }
}
