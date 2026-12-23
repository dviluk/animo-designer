import { extractFigThumbnailFromReader } from '@open-pencil/fig'

import { storageLocationOf } from '@/app/integrations/storage/location'
import type { StorageLocation } from '@/app/integrations/storage/types'
import { evictLocalFigCache } from '@/app/storage/cache-eviction'
import { getLocalCanvasStore } from '@/app/storage/local-store'
import type { LocalCanvasStore } from '@/app/storage/local-store/store'
import type { LocalCanvasWriteInput } from '@/app/storage/local-store/types'
import { enqueuePutCanvas } from '@/app/storage/sync/engine'
import { emitStorageWorkspaceEvent } from '@/app/storage/workspace/events'

export type StoragePersistenceDependencies = {
  store: LocalCanvasStore
  enqueueCanvas(canvasId: string, revision: number): Promise<void>
}

export type PersistStorageCanvasOptions = StorageLocation &
  Pick<LocalCanvasWriteInput, 'shown' | 'editsIn'> & {
    canvasId: string
    name: string
    /** The `.fig`; a save hands over a Blob, which is stored without being read whole. */
    figBytes: Uint8Array | Blob
    /** The cover the save drew, for a provider that shows one; syncing sends it with the file. */
    coverBytes?: Uint8Array | null
  }

/** The preview a `.fig` carries, read in place. */
function figThumbnail(fig: Uint8Array | Blob): Promise<Uint8Array | null> {
  return extractFigThumbnailFromReader(
    fig instanceof Blob
      ? {
          size: fig.size,
          read: async (start, endExclusive) =>
            new Uint8Array(await fig.slice(start, endExclusive).arrayBuffer())
        }
      : {
          size: fig.byteLength,
          read: async (start, endExclusive) => fig.subarray(start, endExclusive)
        }
  )
}

/** Write locally before scheduling remote synchronization. */
export async function persistStorageCanvasLocally(
  options: PersistStorageCanvasOptions,
  dependencies?: StoragePersistenceDependencies
): Promise<{ revision: number }> {
  const runtime = dependencies ?? {
    store: getLocalCanvasStore(),
    enqueueCanvas: enqueuePutCanvas
  }
  const thumbnailBytes = await figThumbnail(options.figBytes)
  const metadata = await runtime.store.writeCanvas({
    id: options.canvasId,
    providerId: options.providerId,
    profileId: options.profileId,
    containerId: options.containerId,
    name: options.name,
    figBytes: options.figBytes,
    thumbBytes: thumbnailBytes,
    coverBytes: options.coverBytes,
    shown: options.shown,
    editsIn: options.editsIn,
    syncStatus: 'pending'
  })
  await runtime.enqueueCanvas(options.canvasId, metadata.revision)
  emitStorageWorkspaceEvent({
    ...storageLocationOf(options),
    documentId: options.canvasId,
    kind: 'changed'
  })
  return { revision: metadata.revision }
}

export type SeedStorageCanvasOptions = StorageLocation & {
  canvasId: string
  name: string
  updatedAt: string
  figBytes: Uint8Array
  thumbnailBytes?: Uint8Array | null
  markSynced?: boolean
  /** The provider revision the bytes are, so later uploads build on it. */
  remoteRevision?: string | null
  /** The epoch of the document's room the bytes belong to, when a ticket for it said so. */
  roomEpoch?: number | null
}

/** Makes a document read from the provider this device's copy. Returns the copy's local revision. */
export async function seedStorageCanvasFromRemote(
  options: SeedStorageCanvasOptions
): Promise<number> {
  const { revision } = await getLocalCanvasStore().writeCanvas({
    id: options.canvasId,
    providerId: options.providerId,
    profileId: options.profileId,
    containerId: options.containerId,
    name: options.name,
    updatedAt: options.updatedAt,
    remoteRevision: options.remoteRevision ?? null,
    roomEpoch: options.roomEpoch ?? null,
    figBytes: options.figBytes,
    // Home shows the preview from the local copy, so a downloaded document brings its own.
    thumbBytes: options.thumbnailBytes ?? (await figThumbnail(options.figBytes)),
    syncStatus: options.markSynced === false ? 'pending' : 'synced'
  })
  if (options.markSynced === false) return revision
  await getLocalCanvasStore().updateMeta(options.canvasId, {
    lastSyncedAt: options.updatedAt || new Date().toISOString(),
    syncStatus: 'synced',
    lastSyncError: null
  })
  await evictLocalFigCache(new Set([options.canvasId]))
  return revision
}
