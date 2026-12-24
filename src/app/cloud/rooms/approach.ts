import { CloudAPIError } from '@open-pencil/cloud/client'
import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { BACKOFF, backoffDelay } from '@open-pencil/std/timing'

import type { EditorStore } from '@/app/editor/session'
import { documentOf, showDocument } from '@/app/editor/stand-in'
import type { StorageDocumentBinding } from '@/app/integrations/storage/types'
import { shownDocument } from '@/app/storage/shown'
import { getTabForStore } from '@/app/tabs'

import { versionsChanged } from '../versions/history'
import { countUnsentFile, isBehind, keepUnsentChanges, moveToNewerVersion } from './newer-version'
import { onceOnServer } from './upload'
import { awaitRoomAfter, type RoomWait } from './wait'

/** A tab on its way into its document's room. */
export interface RoomApproach {
  store: EditorStore
  binding: StorageDocumentBinding
  nextTicket: () => Promise<CollaborationTicket>
  /** Whether the tab still shows the document, which may move while an answer is on its way. */
  current: () => boolean
  /** Aborts once the tab closes. */
  closed: AbortSignal
  /** Whether the tab reads the document before it joins; an older version makes it so. */
  rereads: boolean
  /** What pauses the tab's edits until the room answers. */
  wait: RoomWait | undefined
}

/** Tabs that may show an older version than their document has: how often they tried, and the next. */
const laterJoins = new WeakMap<
  EditorStore,
  { attempt: number; timer: ReturnType<typeof setTimeout> }
>()

/** Whether the server says the document is gone, or no longer this account's to open. */
export const isShutOut = (error: unknown) =>
  error instanceof CloudAPIError && (error.status === 403 || error.status === 404)

/**
 * Has a tab whose approach to its room failed with `error` try again, unless it closed, when it
 * may show an older version than its document has. Any other waits to be asked, as by a sign-in.
 * `join` is how it tries.
 */
export function joinLater(
  store: EditorStore,
  { moving, rereads }: { moving: boolean; rereads: boolean },
  error: unknown,
  join: (entry: { rereads: boolean }) => Promise<void>
): void {
  const earlier = laterJoins.get(store)
  if ((!moving && !rereads && !earlier) || isShutOut(error)) return
  clearTimeout(earlier?.timer)
  const attempt = earlier ? earlier.attempt + 1 : 0
  const timer = setTimeout(
    () => {
      if (getTabForStore(store)) void join({ rereads }).catch(() => undefined)
    },
    backoffDelay(attempt, BACKOFF.retry)
  )
  laterJoins.set(store, { attempt, timer })
}

/** Ends the tries of a tab that is in its room. */
export function stopJoiningLater(store: EditorStore): void {
  clearTimeout(laterJoins.get(store)?.timer)
  laterJoins.delete(store)
}

/**
 * Has a tab that stays on an older version for now save by itself again, which its old room may
 * have done for it. The server takes no such save over the newer version: it is a conflict there.
 * Until a ticket says what the person may do, only edits they made here show that they may edit.
 */
function saveOnItsOwn(
  store: EditorStore,
  documentId: string,
  ticket: CollaborationTicket | undefined
): void {
  const leftUnsaved = shownDocument(documentOf(store), documentId)?.leftUnsaved === true
  if (ticket ? ticket.permission !== 'edit' : !leftUnsaved) return
  store.state.autosaveEnabled = true
  if (leftUnsaved) store.markDocumentChanged()
}

/**
 * The ticket for the room of the version the tab shows, once it shows the document's newest one:
 * a newer version is read first, with the tab's edits paused until it is in. Null when the
 * document has no room, or left the tab meanwhile.
 */
export async function ticketToJoin(approach: RoomApproach): Promise<CollaborationTicket | null> {
  const { store, binding, nextTicket, current, closed } = approach
  let ticket: CollaborationTicket | undefined
  try {
    // A new document's room opens once its first upload has created it on the server.
    ticket = await onceOnServer(binding.documentId, nextTicket, closed)
    // What follows asks which version the tab has, which a preview shown over it can't say.
    showDocument(store)
    while (current() && ticket.provider === 'relay') {
      approach.rereads ||= await isBehind(store, binding.documentId, ticket, closed)
      if (!approach.rereads) {
        const beforeJoining = ticket.permission === 'view' ? keepUnsentChanges : countUnsentFile
        await beforeJoining(store, binding.documentId)
        return current() ? ticket : null
      }
      if (!current()) return null
      const newest = ticket
      approach.wait = await awaitRoomAfter(store, approach.wait, () =>
        moveToNewerVersion(store, binding, newest)
      )
      approach.rereads = false
      // The restore is in the history now; the old room closed before it could say so.
      versionsChanged(store)
      // The document may have moved again, and a ticket is good only for a while.
      ticket = await nextTicket()
    }
    return null
  } catch (error) {
    if (current()) saveOnItsOwn(store, binding.documentId, ticket)
    throw error
  }
}
