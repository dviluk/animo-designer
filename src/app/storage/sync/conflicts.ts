import { createStorageAdapter, storageLocationOf } from '@/app/integrations/storage'
import type { StorageDocumentContent, StorageLocation } from '@/app/integrations/storage/types'
import { createCanvasId } from '@/app/storage/id'
import { getLocalCanvasStore } from '@/app/storage/local-store'
import { kickSyncEngine } from '@/app/storage/sync/engine'
import { getOutbox } from '@/app/storage/sync/outbox'
import {
  persistStorageCanvasLocally,
  seedStorageCanvasFromRemote
} from '@/app/storage/sync/persist'
import { emitStorageWorkspaceEvent } from '@/app/storage/workspace/events'

/**
 * Ways out of a conflict, where this device holds edits made from a revision the provider has
 * since replaced. Until one runs, both versions are kept: the local bytes here and the newer
 * revision on the provider.
 */

async function conflictedCanvas(canvasId: string) {
  const store = getLocalCanvasStore()
  const meta = await store.getMeta(canvasId)
  if (meta?.syncStatus !== 'conflict') {
    throw new Error('This document has no conflict to resolve')
  }
  return { store, meta }
}

/** Drops a document's queued uploads, for edits that are kept elsewhere. */
export async function dropCanvasUploads(canvasId: string): Promise<void> {
  const outbox = getOutbox()
  const jobs = await outbox.list()
  await Promise.all(
    jobs
      .filter((job) => job.canvasId === canvasId && job.type !== 'deleteCanvas')
      .map((job) => outbox.remove(job.id))
  )
}

/** Discards this device's edits and takes the provider's newer revision. */
export async function takeStoredVersion(canvasId: string): Promise<void> {
  const { meta } = await conflictedCanvas(canvasId)
  const location = storageLocationOf(meta)
  const content = await createStorageAdapter(location).getDocument(canvasId)
  await adoptStoredVersion(location, canvasId, { ...content, name: content.name ?? meta.name })
}

/**
 * Makes `content`, just read from the provider, this device's copy, dropping queued uploads, as
 * after the document was restored to a version elsewhere. Returns the copy's local revision.
 */
export async function adoptStoredVersion(
  location: StorageLocation,
  canvasId: string,
  content: StorageDocumentContent & { name: string; roomEpoch?: number }
): Promise<number> {
  await dropCanvasUploads(canvasId)
  const revision = await seedStorageCanvasFromRemote({
    ...storageLocationOf(location),
    canvasId,
    name: content.name,
    updatedAt: new Date().toISOString(),
    figBytes: content.bytes,
    remoteRevision: content.revision,
    roomEpoch: content.roomEpoch
  })
  emitStorageWorkspaceEvent({
    ...storageLocationOf(location),
    documentId: canvasId,
    kind: 'changed'
  })
  return revision
}

/** Saves `figBytes` as a new document at `location`, uploaded from this device. Returns its ID. */
export async function saveNewDocument(
  location: StorageLocation,
  name: string,
  figBytes: Uint8Array
): Promise<string> {
  const canvasId = createCanvasId()
  await persistStorageCanvasLocally({ ...storageLocationOf(location), canvasId, name, figBytes })
  return canvasId
}

/**
 * Saves this device's edits as a new document beside the original, then takes the provider's
 * revision for the original. Returns the copy's ID.
 */
export async function keepBothVersions(canvasId: string, copyName: string): Promise<string> {
  const { store, meta } = await conflictedCanvas(canvasId)
  const local = await store.readFig(canvasId)
  if (!local?.byteLength) throw new Error('This device no longer has its version of the document')
  const copyId = await saveNewDocument(meta, copyName, local)
  await takeStoredVersion(canvasId)
  return copyId
}

/** Uploads this device's edits over the provider's newer revision. */
export async function replaceStoredVersion(canvasId: string): Promise<void> {
  const { store, meta } = await conflictedCanvas(canvasId)
  // Replacing builds on the provider's newest revision; a conflict that couldn't name it is
  // looked up first, or the upload would build on the old base and conflict again.
  const newest =
    meta.conflictRevision ??
    (await createStorageAdapter(storageLocationOf(meta)).listDocuments()).find(
      (document) => document.id === canvasId
    )?.revision
  await store.updateMeta(canvasId, {
    syncStatus: 'pending',
    remoteRevision: newest ?? meta.remoteRevision ?? null,
    conflictRevision: null,
    lastSyncError: null
  })
  const outbox = getOutbox()
  const jobs = (await outbox.list()).filter(
    (job) => job.canvasId === canvasId && job.type === 'putCanvas'
  )
  if (jobs.length === 0) {
    await outbox.enqueue({ canvasId, type: 'putCanvas', revision: meta.revision })
  } else {
    const now = Date.now()
    await Promise.all(jobs.map((job) => outbox.update({ ...job, nextAttemptAt: now })))
  }
  emitStorageWorkspaceEvent({ ...storageLocationOf(meta), documentId: canvasId, kind: 'changed' })
  void kickSyncEngine()
}
