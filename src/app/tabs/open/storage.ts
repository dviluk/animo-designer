import { errorMessage } from '@open-pencil/std/errors'

import { describeDiagnosticError, recordStorageFailure } from '@/app/diagnostics'
import { viewDiagnosticsAction } from '@/app/diagnostics/view'
import { readFigDocument } from '@/app/document/io/fig'
import type { EditorPreparationHandle } from '@/app/editor/preparation/types'
import type { EditorStore } from '@/app/editor/session'
import { notificationMessages } from '@/app/i18n/notifications'
import {
  activeStorageProviderID,
  createStorageAdapter,
  sameStorageDocument,
  storageLocationOf,
  type StorageDocument,
  type StorageDocumentBinding,
  type StorageLocation
} from '@/app/integrations/storage'
import { rememberRecentStorageDocument } from '@/app/recent-files'
import { toast } from '@/app/shell/ui'
import { getLocalCanvasStore, type LocalCanvasMeta } from '@/app/storage/local-store'
import { rememberShown, type ShownDocument } from '@/app/storage/shown'
import { seedStorageCanvasFromRemote } from '@/app/storage/sync/persist'
import { figFile } from '@/app/tabs/open/fig'
import {
  failPreparation,
  releaseOpeningTab,
  reusableTabStore,
  showImportedGraph
} from '@/app/tabs/open/show'
import { emptyDocumentGraph, getTabsSnapshot, switchTab, type Tab } from '@/app/tabs/state'

/**
 * Whether this device's copy can open in place of downloading: it has unsent changes or a
 * conflict to resolve, or it is based on the revision the provider lists. Providers without
 * revisions fall back to comparing modification times.
 */
export function localCopyIsCurrent(local: LocalCanvasMeta, document: StorageDocument): boolean {
  if (local.syncStatus !== 'synced') return true
  if (document.revision != null) return local.remoteRevision === document.revision
  return !document.metadataAuthoritative || local.updatedAt >= document.updatedAt
}

/** A stored document's bytes, and which version of it they are. */
export interface ReadStorageDocument {
  bytes: Uint8Array
  shown: Pick<ShownDocument, 'revision' | 'roomEpoch' | 'local' | 'readUnsent'>
}

/** A stored document as this device's copy when that is current, otherwise downloaded and kept. */
async function readStorageDocument(
  binding: StorageDocumentBinding,
  document: StorageDocument,
  load: EditorPreparationHandle
): Promise<ReadStorageDocument> {
  load.update({ phase: 'reading', detail: document.name })
  const device = getLocalCanvasStore()
  const localMetadata = await device.getMeta(document.id)
  load.signal.throwIfAborted()
  const localBytes = localMetadata?.hasFig ? await device.readFig(document.id) : null
  load.signal.throwIfAborted()
  if (localBytes && localMetadata && localCopyIsCurrent(localMetadata, document)) {
    const { revision, remoteRevision, roomEpoch, syncStatus, editsIn } = localMetadata
    return {
      bytes: localBytes,
      shown: {
        revision: remoteRevision ?? null,
        roomEpoch: roomEpoch ?? null,
        local: revision,
        readUnsent: syncStatus !== 'synced' && editsIn === undefined
      }
    }
  }

  const content = await createStorageAdapter(binding).getDocument(
    document.id,
    (progress) =>
      load.update({
        phase: 'reading',
        detail: document.name,
        completed: progress.transferredBytes,
        total: progress.totalBytes,
        unit: 'bytes'
      }),
    load.signal
  )
  const local = await seedStorageCanvasFromRemote({
    ...storageLocationOf(binding),
    canvasId: document.id,
    name: document.name,
    updatedAt: document.updatedAt,
    figBytes: content.bytes,
    remoteRevision: content.revision,
    roomEpoch: content.roomEpoch
  })
  load.signal.throwIfAborted()
  return {
    bytes: content.bytes,
    shown: {
      revision: content.revision,
      roomEpoch: content.roomEpoch ?? null,
      local,
      readUnsent: false
    }
  }
}

function findStorageTab(target: StorageDocumentBinding): Tab | undefined {
  return getTabsSnapshot().find((tab) => {
    const binding = tab.store.getStorageBinding()
    return binding !== null && sameStorageDocument(binding, target)
  })
}

async function showStorageDocument(
  store: EditorStore,
  binding: StorageDocumentBinding,
  document: StorageDocument,
  load: EditorPreparationHandle,
  given?: ReadStorageDocument
): Promise<void> {
  // A document an app created through the API holds nothing yet: it opens empty, as a document
  // made here starts, and its first save gives it its first revision.
  // A copy this device still holds, such as one whose first upload failed, comes before that.
  const local = getLocalCanvasStore()
  if (!given && document.revision === null && !(await local.getMeta(document.id))?.hasFig) {
    await showImportedGraph(
      store,
      emptyDocumentGraph(document.kind ?? 'design'),
      () => {
        store.setStorageDocumentSource(binding, document.name)
        rememberShown(store.graph, document.id, { revision: null })
      },
      load
    )
    return
  }
  const { bytes, shown } = given ?? (await readStorageDocument(binding, document, load))
  const file = figFile(bytes, document.name)
  load.update({ phase: 'decoding', detail: document.name })
  const imported = await readFigDocument(file, load.signal)
  await showImportedGraph(
    store,
    imported,
    () => {
      store.setStorageDocumentSource(binding, document.name)
      rememberShown(store.graph, document.id, shown)
    },
    load
  )
}

/**
 * Shows what this device now holds for a tab's stored document, as after a conflict, or `given`,
 * a version just taken from its storage with the name it has there.
 */
export async function reloadStorageDocumentInTab(
  store: EditorStore,
  given?: ReadStorageDocument & { name: string }
): Promise<void> {
  const binding = store.getStorageBinding()
  if (!binding) return
  const name = given?.name ?? store.state.documentName
  const load = store.preparationController.begin({ kind: 'storage-open', subject: name })
  try {
    await showStorageDocument(
      store,
      binding,
      { id: binding.documentId, name, updatedAt: new Date().toISOString() },
      load,
      given
    )
    load.complete()
  } catch (error) {
    failPreparation(load, 'read-failed', error)
    throw error
  }
}

export async function openStorageDocumentInNewTab(
  document: StorageDocument,
  location: StorageLocation = { providerId: activeStorageProviderID.value }
): Promise<EditorStore> {
  const binding: StorageDocumentBinding = {
    ...storageLocationOf(location),
    documentId: document.id
  }
  const existing = findStorageTab(binding)
  if (existing) {
    switchTab(existing.id)
    rememberRecentStorageDocument(binding, document.name, existing.store.state.documentKind)
    return existing.store
  }

  const opening = reusableTabStore()
  const { store } = opening
  store.state.documentName = document.name
  const load = store.preparationController.begin({
    kind: 'storage-open',
    subject: document.name
  })
  let succeeded = false
  try {
    await showStorageDocument(store, binding, document, load)
    rememberRecentStorageDocument(binding, document.name, store.state.documentKind)
    succeeded = true
  } catch (error) {
    if (!load.signal.aborted) {
      const diagnostic = describeDiagnosticError(error)
      load.fail({
        code: 'read-failed',
        message: errorMessage(error),
        retryable: diagnostic.retryable ?? true
      })
      recordStorageFailure({ operation: 'download', ...diagnostic })
      toast.error(
        notificationMessages.get().openFileFailed({
          name: document.name,
          error: errorMessage(error)
        }),
        viewDiagnosticsAction()
      )
    }
    await releaseOpeningTab(opening)
    throw error
  } finally {
    if (succeeded) load.complete()
  }
  return store
}
