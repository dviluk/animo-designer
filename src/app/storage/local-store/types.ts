import type { StorageProviderID } from '@/app/integrations/storage/types'

/** Where a stored canvas lives besides its provider; see `StorageLocation`. */
type LocalCanvasLocation = {
  profileId?: string
  containerId?: string
}

/** `trashed`: the provider holds the document in its Trash, and saves wait for a restore. */
export type LocalSyncStatus = 'synced' | 'pending' | 'error' | 'conflict' | 'trashed'

/** Metadata for a stored canvas cached on device (document bytes stored separately). */
export type LocalCanvasMeta = LocalCanvasLocation & {
  id: string
  providerId: StorageProviderID
  name: string
  updatedAt: string
  /** Monotonic local revision; increments on each local write. */
  revision: number
  syncStatus: LocalSyncStatus
  lastSyncedAt: string | null
  lastSyncError: string | null
  /** Soft-deleted; hidden from UI until remote delete completes. */
  tombstoned: boolean
  hasFig: boolean
  hasThumb: boolean
  /** Size of the cached fig blob in bytes (set on write; backfilled by eviction). */
  figSize?: number
  /** Last time this canvas was opened on this device (LRU eviction key). */
  lastOpenedAt?: string
  /** The provider revision the local bytes were edited from, when the provider tracks them. */
  remoteRevision?: string | null
  /** The newer provider revision found when an upload conflicted, kept until resolved. */
  conflictRevision?: string | null
  /** The epoch of the document's room the local bytes belong to, once a window joined one with them. */
  roomEpoch?: number | null
  /** Where else the edits in the local bytes are; absent when nowhere else is known. */
  editsIn?: LocalEditsPlace
  /** The local revision last kept in a copy, which another window that read it needn't keep. */
  copiedRevision?: number
}

/**
 * Where the edits in a device's copy of a document are besides it: `room`, in the document's room,
 * or in a copy made since; `room-copy`, only in this device's own copy of that room, which the room
 * takes once a window is back in it, and which stays behind when the document moves to another;
 * `relay`, there as well, though the room's relay had them all as the window lost it.
 */
export type LocalEditsPlace = 'room' | 'room-copy' | 'relay'

/** Index-only row for remote canvases not yet downloaded (no fig body). */
export type LocalCanvasIndexInput = Omit<
  LocalCanvasMeta,
  'hasFig' | 'hasThumb' | 'tombstoned' | 'revision'
> & {
  revision?: number
  hasFig?: boolean
  hasThumb?: boolean
}

export type LocalCanvasWriteInput = LocalCanvasLocation & {
  id: string
  providerId: StorageProviderID
  name: string
  updatedAt?: string
  /** The `.fig`; a Blob, as a save produces, is stored without being read into memory. */
  figBytes: Uint8Array | Blob
  thumbBytes?: Uint8Array | null
  /**
   * The cover the save drew for a provider that shows one, as Cloud's gallery does; a write
   * without one drops the cover an earlier write left, which no longer matches the file.
   */
  coverBytes?: Uint8Array | null
  /** If set, keep this revision; otherwise increment from existing. */
  revision?: number
  syncStatus?: LocalSyncStatus
  /** Replaces the base revision, as when the bytes come straight from the provider. */
  remoteRevision?: string | null
  /** The epoch of the document's room the bytes belong to; without it the copy keeps the one it has. */
  roomEpoch?: number | null
  /**
   * What the window that saves the bytes shows. When this device's copy is of a newer version, as
   * once another window moved on to one, the write is refused with a `NewerLocalCopyError`.
   */
  shown?: { roomEpoch: number | null; local: number | null }
  /** Where else the edits in the bytes are; absent when nowhere else is known. */
  editsIn?: LocalEditsPlace
}

/**
 * This device's copy already is of a newer version of the document than the one being written, as
 * when another window moved on to a version it was restored to. The copy stays as it is.
 */
export class NewerLocalCopyError extends Error {
  override readonly name = 'NewerLocalCopyError'
  constructor() {
    super('This device holds a newer version of the document')
  }
}

/** The state a copy must still be in for a conditional removal to go ahead. */
export type LocalCanvasState = Pick<LocalCanvasMeta, 'revision' | 'syncStatus' | 'tombstoned'>
