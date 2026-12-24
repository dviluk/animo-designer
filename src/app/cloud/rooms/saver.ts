import { isEqual } from 'es-toolkit'
import * as v from 'valibot'
import { onScopeDispose, watch } from 'vue'

import { cloudPresenceSchema } from '@open-pencil/cloud/contract'
import { minOf } from '@open-pencil/std/arrays'

import type { RoomSession } from '@/app/collab/session'
import type { EditorStore } from '@/app/editor/session'
import { documentOf } from '@/app/editor/stand-in'
import { createStorageAdapter } from '@/app/integrations/storage'
import { getLocalCanvasStore, type LocalCanvasMeta } from '@/app/storage/local-store'
import { shownDocument } from '@/app/storage/shown'
import { dropCanvasUploads, kickSyncEngine, replaceStoredVersion } from '@/app/storage/sync'
import { onStorageWorkspaceEvent } from '@/app/storage/workspace/events'

import { keepDeviceFile } from './newer-version'

/**
 * The editor that saves the room's document: the one with the lowest presence client among
 * signed-in editors, as the relay stamps them. Guests from a link may edit but cannot save.
 * Everyone else sees edits through the room, so nobody's revision conflicts with anyone else's.
 */
export function electCloudSaver(
  presence: ReadonlyMap<number, Record<string, unknown>>,
  self: { clientId: number; canSave: boolean }
): number | null {
  const editors = [...presence]
    .filter(([clientId, state]) => {
      if (clientId === self.clientId) return self.canSave
      const cloud = v.safeParse(cloudPresenceSchema, state.cloud)
      return cloud.success && cloud.output.permission === 'edit' && cloud.output.kind === 'user'
    })
    .map(([clientId]) => clientId)
  return editors.length ? minOf(editors) : null
}

/** The document's latest revision on its server, null when it can't say. */
async function newestRevision(store: EditorStore): Promise<string | null> {
  const binding = store.getStorageBinding()
  if (!binding) return null
  const documents = await createStorageAdapter(binding).listDocuments()
  return documents.find((document) => document.id === binding.documentId)?.revision ?? null
}

/** Whether the file on this device is one another window left, which this one never read. */
function isAnotherWindows(store: EditorStore, { id, revision }: LocalCanvasMeta): boolean {
  const shown = shownDocument(documentOf(store), id)
  return shown !== null && shown.local !== revision
}

/**
 * Takes back a file on this device that the document's server doesn't have. The room has answered,
 * so its document has what this tab saved or read there and maybe others' edits since: the file
 * would put an older one over them. The tab counts as changed instead, and saves what the room
 * holds. A file another window saved outside this room has edits the room never heard of, so it is
 * kept in a copy first.
 */
async function replaceQueuedFile(store: EditorStore, documentId: string): Promise<void> {
  const meta = await getLocalCanvasStore().getMeta(documentId)
  const shown = shownDocument(documentOf(store), documentId)
  if (!meta?.hasFig || meta.syncStatus === 'synced' || !shown) return
  const roomHasEdits =
    meta.editsIn === 'room' || (meta.editsIn !== undefined && meta.roomEpoch === shown.roomEpoch)
  const binding = store.getStorageBinding()
  if (binding && !roomHasEdits && isAnotherWindows(store, meta)) {
    await keepDeviceFile(binding, store.state.documentName, meta)
  }
  await dropCanvasUploads(documentId)
  store.markDocumentChanged()
}

/**
 * Keeps this tab saving only while it is the room's saver, for as long as the current effect
 * scope runs. A tab that stops drops its queued uploads, since the room holds those edits; the
 * saver overwrites a revision it conflicts with, since the room's document already has every edit
 * in it, unless that revision is a restore, which moves the room on instead. The saver saves
 * whatever edits the room holds unsaved, its own or anyone's, and once the server has them tells
 * the room so. All of that waits until the room said what it holds: before, the tab shows only its
 * own file. `canSave` says whether the tab may be the saver at all, asked at each election. Returns
 * whether this tab saves now.
 */
export function followSaver(
  store: EditorStore,
  session: RoomSession,
  canSave: () => boolean,
  roomIsCurrent: () => Promise<boolean>
): () => boolean {
  let saving: boolean | null = null
  const documentId = () => store.getStorageBinding()?.documentId ?? null
  /**
   * Whether this tab still saves for the room, asked after every wait on the server: a tab that
   * left meanwhile, as by signing out or closing, does nothing more for it.
   */
  const stillSaves = async () => (await roomIsCurrent()) && saving === true
  onScopeDispose(() => {
    saving = null
  })

  async function decide() {
    const self = { clientId: session.clientId, canSave: canSave() }
    const saver = electCloudSaver(session.presence(), self)
    const next = saver === session.clientId
    if (next === saving) return
    saving = next
    store.state.autosaveEnabled = next
    // Edits an earlier saver left without uploading, or made where nobody saved, are this tab's now.
    if (next && session.saves.unsaved()) store.markDocumentChanged()
    const id = documentId()
    if (!id) return
    if (!next) await dropCanvasUploads(id)
    else await catchUpWithServer(id)
  }

  /** Builds on the server's latest revision, whose every edit the room holds, and saves the rest. */
  async function catchUpWithServer(id: string) {
    if (!saving || !session.settled.value) return
    await replaceQueuedFile(store, id)
    const newest = await newestRevision(store).catch(() => null)
    // Asked after the revision was, so one a restore made meanwhile is never built on.
    if (!(await stillSaves())) return
    if (newest) await getLocalCanvasStore().updateMeta(id, { remoteRevision: newest })
    // Only a stored document saves without asking where; the room never adds a file prompt.
    if (store.getStorageBinding() && store.hasUnsavedChanges()) await store.saveFigFile()
  }

  /** Tells the room its edits are saved once this tab's upload of all of them is on the server. */
  async function markUploaded(id: string) {
    const clean = () => saving === true && !store.hasUnsavedChanges()
    if (!clean() || !session.saves.unsaved()) return
    const counts = session.saves.counts()
    const meta = await getLocalCanvasStore().getMeta(id)
    // An edit that arrived meanwhile is in a later save, and so is not saved yet.
    if (meta?.syncStatus !== 'synced' || !clean() || !isEqual(counts, session.saves.counts()))
      return
    session.saves.markSaved(counts)
  }

  async function settleConflict(id: string) {
    if (!saving || !session.settled.value) return
    const meta = await getLocalCanvasStore().getMeta(id)
    if (meta?.syncStatus !== 'conflict' || !(await stillSaves())) return
    if (isAnotherWindows(store, meta)) return catchUpWithServer(id)
    await replaceStoredVersion(id)
    await kickSyncEngine()
  }

  watch(session.peers, () => void decide(), { immediate: true })
  watch(session.settled, () => {
    // The room has the tab's edits from here on, those it counted as unsaved meanwhile too.
    if (saving === false) store.markDocumentSaved()
    const id = documentId()
    if (id) void catchUpWithServer(id)
  })
  // Edits in a tab that does not save are kept by the room and uploaded by the saver, so the
  // tab neither calls them unsaved nor asks about them on closing.
  watch(
    () => store.hasUnsavedChanges(),
    (dirty) => {
      if (dirty && saving === false) store.markDocumentSaved()
      const id = documentId()
      if (!dirty && id) void markUploaded(id)
    }
  )
  // What the tab takes from the room is no edit of its own; the room says what is unsaved.
  onScopeDispose(
    session.saves.onChange(() => {
      if (saving === true && session.saves.unsaved()) store.markDocumentChanged()
    })
  )
  onScopeDispose(
    onStorageWorkspaceEvent((event) => {
      const id = documentId()
      if (!id || event.documentId !== id) return
      void settleConflict(id)
      void markUploaded(id)
    })
  )
  return () => saving === true
}
