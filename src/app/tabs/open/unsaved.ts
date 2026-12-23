import { createDeferred } from '@open-pencil/std/async'

import type { EditorStore } from '@/app/editor/session'
import { readFigBytes } from '@/app/tabs/open/fig'
import { failPreparation, showImportedGraph } from '@/app/tabs/open/show'
import { createTab, getActiveTabId, switchTab } from '@/app/tabs/state'

/**
 * Opens a `.fig`'s bytes as an unsaved document in a tab of its own, behind the one in front, so
 * closing it asks and saving it asks where. Resolves once the document is in the tab, which draws
 * it when someone looks.
 */
export async function openUnsavedDocument(name: string, bytes: Uint8Array): Promise<EditorStore> {
  const imported = await readFigBytes(bytes, name)
  const front = getActiveTabId()
  const { store } = createTab()
  if (front) switchTab(front)
  store.state.documentName = name
  const load = store.preparationController.begin({ kind: 'document-open', subject: name })
  const placed = createDeferred<undefined>()
  void showImportedGraph(
    store,
    imported,
    () => {
      store.state.documentName = name
      store.markDocumentChanged()
      placed.resolve(undefined)
    },
    load
  )
    .then(() => load.complete())
    .catch((error: unknown) => {
      failPreparation(load, 'decode-failed', error)
      placed.reject(error)
    })
  await placed.promise
  return store
}
