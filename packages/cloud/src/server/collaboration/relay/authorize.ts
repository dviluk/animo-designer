import {
  collaborationPrincipalSchema,
  type CollaborationPrincipal,
  type DocumentPermission
} from '#cloud/contract'
import type { DocumentAccessChange } from '#cloud/server/documents/access'
import { jwtVerify } from 'jose'
import * as v from 'valibot'

import type { RelayErrorIds } from './options'
import { ticketShareSchema, type TicketShare } from './schema'

const relayClaimsSchema = v.object({
  documentId: v.pipe(v.string(), v.uuid()),
  roomId: v.string(),
  principal: collaborationPrincipalSchema,
  permission: v.picklist(['view', 'edit']),
  roomEpoch: v.pipe(v.number(), v.integer(), v.minValue(0)),
  serverEnforcedWrites: v.literal(true),
  share: v.optional(ticketShareSchema),
  exp: v.pipe(v.number(), v.integer())
})

export type RelayAuthorization = {
  roomId: string
  documentId: string
  roomEpoch: number
  permission: DocumentPermission
  principal: CollaborationPrincipal
  /** When the ticket stops being valid, in milliseconds since the epoch. */
  expiresAt: number
  /** The link its holder came by; absent for someone in the room by an access of their own. */
  share?: TicketShare
}

/** Verifies a collaboration ticket issued for the relay; throws for anything else. */
export async function authorizeRelayTicket(
  token: string,
  authSecret: string
): Promise<RelayAuthorization> {
  const verified = await jwtVerify(token, new TextEncoder().encode(authSecret), {
    algorithms: ['HS256']
  })
  const claims = v.parse(relayClaimsSchema, verified.payload)
  if (claims.roomId !== `cloud:${claims.documentId}:${claims.roomEpoch}`) {
    throw new Error('Collaboration ticket names a different room')
  }
  return {
    roomId: claims.roomId,
    documentId: claims.documentId,
    roomEpoch: claims.roomEpoch,
    permission: claims.permission,
    principal: claims.principal,
    expiresAt: claims.exp * 1000,
    ...(claims.share && { share: claims.share })
  }
}

/** A verified ticket's document, and its person when they signed in rather than came as a guest. */
export function ticketIds({ documentId, principal }: RelayAuthorization): RelayErrorIds {
  return principal.kind === 'user' ? { documentId, userId: principal.userId } : { documentId }
}

/** Whether the ticket's holder is in the room by the access `of` names. */
export function cameBy(
  { principal, share }: RelayAuthorization,
  of: DocumentAccessChange['of']
): boolean {
  if ('shareId' in of) return share?.id === of.shareId
  return !share && principal.kind === 'user' && principal.userId === of.userId
}

export function principalKey(principal: CollaborationPrincipal): string {
  return principal.kind === 'user' ? `user:${principal.userId}` : `guest:${principal.guestId}`
}
