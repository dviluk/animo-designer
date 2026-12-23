import { messageStores } from '@open-pencil/vue/i18n'

import { createStorageAdapter, sameStorageLocation } from '@/app/integrations/storage'
import type { StorageDocumentBinding } from '@/app/integrations/storage/types'
import { toast } from '@/app/shell/ui'
import { getLocalCanvasStore } from '@/app/storage/local-store'
import { followUpload, kickSyncEngine, saveNewDocument } from '@/app/storage/sync'
import { nextUniqueStorageName } from '@/app/storage/unique-name'
import {
  getTabForStore,
  openStorageDocumentInNewTab,
  openUnsavedDocument,
  switchTab
} from '@/app/tabs'

import { cloudConnection } from '../sessions/connection'
import { unsavedCopyName } from './unsaved-copy-name'

/** Changes only a window or this device has of a document that moved on to a newer version. */
export interface UnsavedChanges {
  /** The document's name. */
  name: string
  /** The document with the changes in it. */
  bytes: Uint8Array
  changedAt: Date
  /** What whoever made them may still do with the document, where that is why they aren't in it. */
  access?: 'ended' | 'view'
}

const messages = () => messageStores['cloud/editor'].get()

/** Whether whoever is signed in may add a document beside this one, as its workspace says. */
function mayAddBeside(binding: StorageDocumentBinding): boolean {
  if (!binding.profileId) return false
  const { state, workspaces } = cloudConnection(binding.profileId)
  const role = workspaces.find((workspace) => workspace.id === binding.containerId)?.role
  return state === 'signed-in' && role !== undefined && role !== 'viewer'
}

/** The names taken beside the document: what its workspace lists, and what waits to be sent. */
async function namesBeside(binding: StorageDocumentBinding): Promise<string[]> {
  const [listed, local] = await Promise.all([
    createStorageAdapter(binding)
      .listDocuments()
      .catch(() => []),
    getLocalCanvasStore().listMetas()
  ])
  const beside = local.filter((meta) => sameStorageLocation(meta, binding))
  return [...listed, ...beside].map(({ name }) => name)
}

/** Says where the changes went until it is dismissed: on this device, then in the workspace. */
function sayWhereCopyIs(binding: StorageDocumentBinding, documentId: string, name: string): void {
  const open = {
    label: messages().unsavedCopyOpen,
    run(shown: number) {
      toast.remove(shown)
      void openStorageDocumentInNewTab(
        { id: documentId, name, updatedAt: new Date().toISOString() },
        binding
      ).catch(() => undefined)
    }
  }
  const waiting = toast.warning(messages().unsavedCopyOnDevice({ name }), open, { sticky: true })
  void sayOnceUploaded()

  async function sayOnceUploaded() {
    const uploaded = (await followUpload(documentId)) === 'uploaded'
    const dismissed = !toast.toasts.value.some(({ id }) => id === waiting)
    if (!uploaded || dismissed) return
    toast.remove(waiting)
    toast.warning(messages().unsavedCopyInWorkspace({ name }), open, { sticky: true })
  }
}

/** Says that changes to the document `name` are in the tab `copy`, and why. */
function whyInTab(name: string, copy: string, access: UnsavedChanges['access']): string {
  if (access === 'ended') return messages().accessEndedCopyInTab({ name, copy })
  if (access === 'view') return messages().viewOnlyCopyInTab({ name, copy })
  return messages().unsavedCopyInTab({ name: copy })
}

/**
 * Keeps changes to a document that moved on to a newer version in a new document beside it, and
 * says so. Someone who may not add one there, such as a guest from a link, or whoever may no longer
 * open or edit the document, gets them in an unsaved tab. `binding` is where the document is
 * stored, null for one opened from a link.
 */
export async function keepUnsavedCopy(
  binding: StorageDocumentBinding | null,
  { name, bytes, changedAt, access }: UnsavedChanges
): Promise<void> {
  const wanted = unsavedCopyName(name, changedAt, messages().unsavedCopyName)
  if (binding && mayAddBeside(binding)) {
    const copyName = nextUniqueStorageName(wanted, await namesBeside(binding))
    const documentId = await saveNewDocument(binding, copyName, bytes)
    void kickSyncEngine()
    sayWhereCopyIs(binding, documentId, copyName)
    return
  }
  const store = await openUnsavedDocument(wanted, bytes)
  toast.warning(
    whyInTab(name, wanted, access),
    {
      label: messages().unsavedCopyOpen,
      run(shown) {
        toast.remove(shown)
        const tab = getTabForStore(store)
        if (tab) switchTab(tab.id)
      }
    },
    { sticky: true }
  )
}
