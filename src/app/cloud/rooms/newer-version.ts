import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { anySignal, DEADLINE_MS } from '@open-pencil/std/timing'

import { beginHoldingEdits, dropHeldEdits } from '@/app/collab/held-edits'
import type { RoomSession } from '@/app/collab/session'
import type { EditorStore } from '@/app/editor/session'
import { createStorageAdapter } from '@/app/integrations/storage'
import type {
  StorageDocumentBinding,
  StorageDocumentContent
} from '@/app/integrations/storage/types'
import { getLocalCanvasStore, type LocalCanvasMeta } from '@/app/storage/local-store'
import {
  enterShownRoom,
  rememberShown,
  shownDocument,
  type ShownDocument
} from '@/app/storage/shown'
import { adoptStoredVersion, followUpload } from '@/app/storage/sync'
import { reloadStorageDocumentInTab } from '@/app/tabs'

import { keepUnsavedCopy } from '../documents/unsaved-copy'

/** What a ticket says of the document's newest version. */
type NewestVersion = Pick<CollaborationTicket, 'roomEpoch' | 'revisionId'>

/** The revision the window shows: what this device's copy is based on while the window's is there. */
async function shownRevision(shown: ShownDocument): Promise<string | null> {
  const meta = await getLocalCanvasStore().getMeta(shown.documentId)
  return meta && meta.revision === shown.local ? (meta.remoteRevision ?? null) : shown.revision
}

/**
 * Whether the window has to read the document again before it joins its room, where its own older
 * file could become the document. A document stays in one room until it is restored to a version,
 * and a window that was in that room follows it there however many revisions were saved since. A
 * window that was in none compares the revision it read; a server from before tickets named the
 * newest one leaves it to join as it is. A window that read edits from this device which nothing
 * recorded reads the document again in any case: the room would replace them unseen.
 */
export async function isBehind(
  store: EditorStore,
  documentId: string,
  newest: NewestVersion,
  signal: AbortSignal
): Promise<boolean> {
  const shown = shownDocument(store.graph, documentId)
  if (!shown) return false
  // A design that was never on the server has no room yet that holds anything else.
  if (shown.readUnsent && shown.revision !== null) return true
  if (shown.roomEpoch !== null) return shown.roomEpoch !== newest.roomEpoch
  if (!newest.revisionId || (await shownRevision(shown)) === newest.revisionId) return false
  // The server can have the window's own upload before the device hears so.
  const meta = await getLocalCanvasStore().getMeta(documentId)
  if (meta?.revision !== shown.local || meta.syncStatus !== 'pending') return true
  await followUpload(documentId, {
    signal: anySignal([signal, AbortSignal.timeout(DEADLINE_MS.request)])
  })
  return (await shownRevision(shown)) !== newest.revisionId
}

/** Runs `task` while no other window of this browser moves the same document on. */
function alone<T>(documentId: string, task: () => Promise<T>): Promise<T> {
  // A test, or a page outside a secure context, has no locks, nor another window beside it.
  const locks = 'locks' in globalThis.navigator ? globalThis.navigator.locks : undefined
  return locks ? locks.request(`open-pencil:newer-version:${documentId}`, task) : task()
}

/**
 * Keeps the edits this window made that no stored revision holds in a copy, as the window shows
 * them, or all it shows when it is `unsent`. `binding` is where the document is stored, null for
 * one opened from a link. Whether it made a copy: a window without such edits makes none.
 */
export async function keepWindowChanges(
  store: EditorStore,
  binding: StorageDocumentBinding | null,
  {
    documentId,
    name,
    unsent = false,
    savedAt = new Date()
  }: { documentId: string; name: string; unsent?: boolean; savedAt?: Date }
): Promise<boolean> {
  // What was edited outside a room was recorded for the next one, which has another document. In a
  // window that was in none, whatever is unsaved is its own.
  const held = dropHeldEdits(store)
  const shown = rememberShown(store.graph, documentId, {})
  if (held || (shown.clients.size === 0 && store.hasUnsavedChanges())) shown.leftUnsaved = true
  beginHoldingEdits(store)
  if (!unsent && !shown.leftUnsaved && !shown.readUnsent) return false
  const editedAt = store.lastEditedAt()
  await keepUnsavedCopy(binding, {
    name,
    bytes: await store.buildFigBytes(),
    changedAt: editedAt === null ? savedAt : new Date(editedAt)
  })
  // Should the newer version still fail to show, the next try makes no second copy.
  rememberShown(store.graph, documentId, { leftUnsaved: false, readUnsent: false })
  store.markDocumentSaved()
  return true
}

/** What this device's copy says once the edits in it are somewhere else as well. */
const keptElsewhere = (revision: number) => ({ editsIn: 'room', copiedRevision: revision }) as const

/** Keeps the file another window left on this device, as `meta` describes it, in a copy. */
export async function keepDeviceFile(
  binding: StorageDocumentBinding,
  name: string,
  meta: LocalCanvasMeta
): Promise<void> {
  const device = getLocalCanvasStore()
  const bytes = await device.readFig(meta.id)
  if (bytes) await keepUnsavedCopy(binding, { name, bytes, changedAt: new Date(meta.updatedAt) })
  await device.updateMeta(meta.id, keptElsewhere(meta.revision))
}

/**
 * Keeps what only this window or only this device has of the document in a copy: the window's own
 * changes, and what a window saved on the device and never sent.
 */
async function keepUnsavedChanges(
  store: EditorStore,
  binding: StorageDocumentBinding,
  { name, roomEpoch }: { name: string; roomEpoch: number }
): Promise<void> {
  const { documentId } = binding
  const device = getLocalCanvasStore()
  const meta = await device.getMeta(documentId)
  const onlyOnDevice = meta?.hasFig && meta.syncStatus !== 'synced' && meta.editsIn !== 'room'
  const local = shownDocument(store.graph, documentId)?.local ?? null
  const showsDevice = meta?.revision === local
  // Another window that read the same file kept its edits already.
  if (local !== null && meta?.copiedRevision === local) {
    rememberShown(store.graph, documentId, { readUnsent: false })
  }
  const kept = await keepWindowChanges(store, binding, {
    documentId,
    name,
    unsent: onlyOnDevice && showsDevice,
    savedAt: meta ? new Date(meta.updatedAt) : undefined
  })
  if (kept && showsDevice) await device.updateMeta(documentId, keptElsewhere(meta.revision))
  // Another window left its edits here, unless one that moved on already is at work on the copy.
  if (onlyOnDevice && !showsDevice && meta.roomEpoch !== roomEpoch) {
    await keepDeviceFile(binding, name, meta)
  }
}

/**
 * Puts `content` on this device, unless another window of this browser already did. Returns the
 * local revision that holds it, null when that window changed the file since.
 */
async function adopt(
  store: EditorStore,
  binding: StorageDocumentBinding,
  content: StorageDocumentContent & { name: string; roomEpoch: number }
): Promise<number | null> {
  const { documentId } = binding
  const meta = await getLocalCanvasStore().getMeta(documentId)
  const showsDevice = meta?.revision === shownDocument(store.graph, documentId)?.local
  if (!showsDevice && meta?.roomEpoch === content.roomEpoch) {
    const same = meta.syncStatus === 'synced' && meta.remoteRevision === content.revision
    return same ? meta.revision : null
  }
  return adoptStoredVersion(binding, documentId, content)
}

/**
 * Shows the document's newest version in the window in place of the one it has, keeping the
 * changes only this window has in a copy first. When anything on the way fails, the window stays as
 * it was: nothing of it is lost, and a later try makes no second copy. The caller pauses the
 * window's edits meanwhile.
 */
export async function moveToNewerVersion(
  store: EditorStore,
  binding: StorageDocumentBinding,
  newest: NewestVersion
): Promise<void> {
  const { documentId } = binding
  const read = await createStorageAdapter(binding).getDocument(documentId)
  const roomEpoch = read.roomEpoch ?? newest.roomEpoch
  const content = { ...read, name: read.name ?? store.state.documentName, roomEpoch }
  const local = await alone(documentId, async () => {
    await keepUnsavedChanges(store, binding, content)
    return adopt(store, binding, content)
  })
  await reloadStorageDocumentInTab(store, {
    bytes: content.bytes,
    name: content.name,
    shown: { revision: content.revision, roomEpoch, local, readUnsent: false }
  })
}

/**
 * Records that the window joined the document's room at `roomEpoch` through `session`, on the
 * device's copy too while that holds what the window shows, so a reload knows which room it was.
 */
export async function rememberRoom(
  store: EditorStore,
  documentId: string,
  roomEpoch: number,
  session: RoomSession
): Promise<void> {
  const { clients, leftUnsaved, local } = rememberShown(store.graph, documentId, {})
  const unsaved = () => session.saves.unsaved(clients)
  enterShownRoom(store.graph, documentId, {
    roomEpoch,
    client: String(session.clientId),
    room: {
      // Until the room answers, it hasn't said what became of the edits made in it before.
      unsaved: () => unsaved() || (leftUnsaved && !session.settled.value),
      editsIn() {
        if (!session.settled.value) return undefined
        return store.state.roomKeepsEdits || !unsaved() ? 'room' : 'room-copy'
      }
    }
  })
  const device = getLocalCanvasStore()
  const meta = await device.getMeta(documentId)
  if (meta?.revision !== local) return
  await device.updateMeta(documentId, { roomEpoch }, { expectedRevision: meta.revision })
}
