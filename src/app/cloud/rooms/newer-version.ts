import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { RELAY_SERVER_PEER } from '@open-pencil/collab'
import { anySignal, DEADLINE_MS } from '@open-pencil/std/timing'

import { beginHoldingEdits, dropHeldEdits } from '@/app/collab/held-edits'
import type { RoomSession } from '@/app/collab/session'
import type { EditorStore } from '@/app/editor/session'
import { documentOf } from '@/app/editor/stand-in'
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

import { keepUnsavedCopy, type UnsavedChanges } from '../documents/unsaved-copy'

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
  const shown = shownDocument(documentOf(store), documentId)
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

/** Whether the file `meta` describes has edits that are nowhere else, as far as that was recorded. */
const isOnlyCopy = ({ hasFig, syncStatus, editsIn }: LocalCanvasMeta): boolean =>
  hasFig && syncStatus !== 'synced' && editsIn !== 'room'

/** Whether some of those never reached the document's room either. */
const isUnsent = (meta: LocalCanvasMeta): boolean => isOnlyCopy(meta) && meta.editsIn !== 'relay'

/**
 * Whether the window read such edits from this device, as `meta` describes its file. A window that
 * was in the room itself knows what the room got, whatever the file says.
 */
const readUnsentFile = ({ clients, local }: ShownDocument, meta: LocalCanvasMeta | null): boolean =>
  clients.size === 0 && meta?.revision === local && isUnsent(meta)

/** What this device's copy says once the edits in it are somewhere else as well. */
const keptElsewhere = (revision: number) => ({ editsIn: 'room', copiedRevision: revision }) as const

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
    savedAt = new Date(),
    access
  }: {
    documentId: string
    name: string
    unsent?: boolean
    savedAt?: Date
    access?: UnsavedChanges['access']
  }
): Promise<boolean> {
  // What was edited outside a room was recorded for the next one, which has another document. In a
  // window that was in none, whatever is unsaved is its own.
  const held = dropHeldEdits(store)
  const shown = rememberShown(documentOf(store), documentId, {})
  if (held || (shown.clients.size === 0 && store.hasUnsavedChanges())) shown.leftUnsaved = true
  beginHoldingEdits(store)
  if (!unsent && !shown.leftUnsaved && !shown.readUnsent) return false
  const editedAt = store.lastEditedAt()
  await keepUnsavedCopy(binding, {
    name,
    bytes: await store.buildFigBytes(),
    changedAt: editedAt === null ? savedAt : new Date(editedAt),
    access
  })
  // Should the newer version still fail to show, the next try makes no second copy.
  rememberShown(documentOf(store), documentId, {
    leftUnsaved: false,
    leftUnsent: false,
    readUnsent: false
  })
  store.markDocumentSaved()
  // Nor does a window that reads the file this one read or saved, which the copy holds as well.
  const device = getLocalCanvasStore()
  const meta = await device.getMeta(documentId)
  if (meta && meta.revision === shown.local) {
    await device.updateMeta(documentId, keptElsewhere(meta.revision))
  }
  return true
}

/**
 * Keeps the file another window left on this device, as `meta` describes it, in a copy. `binding`
 * is where the document is stored, null when the copy goes to an unsaved tab.
 */
export async function keepDeviceFile(
  binding: StorageDocumentBinding | null,
  name: string,
  meta: LocalCanvasMeta,
  access?: UnsavedChanges['access']
): Promise<void> {
  const device = getLocalCanvasStore()
  const bytes = await device.readFig(meta.id)
  if (bytes) {
    await keepUnsavedCopy(binding, { name, bytes, changedAt: new Date(meta.updatedAt), access })
  }
  await device.updateMeta(meta.id, keptElsewhere(meta.revision))
}

/**
 * Keeps the file a window that closed left on this device in an unsaved tab, when it has edits the
 * room never got and the document takes none any more from whoever made them.
 */
export async function keepFileLeftHere(
  store: EditorStore,
  documentId: string,
  access: UnsavedChanges['access']
): Promise<void> {
  const meta = await getLocalCanvasStore().getMeta(documentId)
  if (
    !meta ||
    !isUnsent(meta) ||
    meta.revision === shownDocument(documentOf(store), documentId)?.local
  )
    return
  await keepDeviceFile(null, store.state.documentName, meta, access)
}

/**
 * Before the window joins the room to edit: what it read from this device that nobody sent counts
 * as its own until the room answers, which may never happen.
 */
export async function countUnsentFile(store: EditorStore, documentId: string): Promise<void> {
  const meta = await getLocalCanvasStore().getMeta(documentId)
  const shown = shownDocument(documentOf(store), documentId)
  if (shown && readUnsentFile(shown, meta)) shown.leftUnsent = true
}

/**
 * Keeps what the window shows and the document's room never got in an unsaved tab, before it joins
 * for someone who may only view from now on: the room takes no edits from them. That is what was
 * drawn in the window without the room, and what it read from this device that nobody sent.
 */
export async function keepUnsentChanges(store: EditorStore, documentId: string): Promise<void> {
  // A tab opened from a link keeps nothing on this device.
  const stored = store.getStorageBinding() !== null
  await alone(documentId, async () => {
    const meta = stored ? await getLocalCanvasStore().getMeta(documentId) : null
    const shown = rememberShown(documentOf(store), documentId, {})
    if (dropHeldEdits(store) || shown.leftUnsent || readUnsentFile(shown, meta)) {
      // While the copy is made as well, which takes seconds for a large document.
      store.setReadOnly(true)
      // Until it is made, so a try that fails leaves them for the next one.
      rememberShown(documentOf(store), documentId, { leftUnsaved: true, leftUnsent: true })
      await keepWindowChanges(store, null, {
        documentId,
        name: store.state.documentName,
        savedAt: meta ? new Date(meta.updatedAt) : undefined,
        access: 'view'
      })
      // The copy has all the window made, so a later one after a restore needn't.
      shown.clients.clear()
    }
    if (stored) await keepFileLeftHere(store, documentId, 'view')
  })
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
  const meta = await getLocalCanvasStore().getMeta(documentId)
  const onlyOnDevice = meta !== null && isOnlyCopy(meta)
  const local = shownDocument(documentOf(store), documentId)?.local ?? null
  const showsDevice = meta?.revision === local
  // Another window that read the same file kept its edits already.
  if (local !== null && meta?.copiedRevision === local) {
    rememberShown(documentOf(store), documentId, { readUnsent: false })
  }
  await keepWindowChanges(store, binding, {
    documentId,
    name,
    unsent: onlyOnDevice && showsDevice,
    savedAt: meta ? new Date(meta.updatedAt) : undefined
  })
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
  const showsDevice = meta?.revision === shownDocument(documentOf(store), documentId)?.local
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
 * Follows which edits `clients` made while the room's relay was away. It gets them once it answers
 * the window again, and keeps whatever it got. `before` says whether some were waiting for it as the
 * window joined.
 */
function followUnsent(
  session: RoomSession,
  clients: ReadonlySet<string>,
  before: boolean
): () => boolean {
  let waiting = before
  /** The edits counted as the relay left; null while it is there. */
  let heard: ReturnType<RoomSession['saves']['counts']> | null = session.saves.counts(clients)
  session.onSynced((peerId) => {
    if (peerId !== RELAY_SERVER_PEER) return
    waiting = false
    heard = null
  })
  session.onPeerLeave((peerId) => {
    if (peerId === RELAY_SERVER_PEER) heard ??= session.saves.counts(clients)
  })
  return () => {
    const known = heard
    if (!known) return false
    const made = session.saves.counts(clients)
    return waiting || [...made].some(([client, count]) => count > (known.get(client) ?? 0))
  }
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
  const { clients, leftUnsaved, leftUnsent, local } = rememberShown(
    documentOf(store),
    documentId,
    {}
  )
  const unsaved = () => session.saves.unsaved(clients)
  const unsent = followUnsent(session, clients, leftUnsent)
  enterShownRoom(documentOf(store), documentId, {
    roomEpoch,
    client: String(session.clientId),
    room: {
      // Until the room answers, it hasn't said what became of the edits made in it before.
      unsaved: () => unsaved() || (leftUnsaved && !session.settled.value),
      unsent,
      editsIn() {
        if (!session.settled.value) return undefined
        if (store.state.roomKeepsEdits || !unsaved()) return 'room'
        return unsent() ? 'room-copy' : 'relay'
      }
    }
  })
  const device = getLocalCanvasStore()
  const meta = await device.getMeta(documentId)
  if (meta?.revision !== local) return
  await device.updateMeta(documentId, { roomEpoch }, { expectedRevision: meta.revision })
}
