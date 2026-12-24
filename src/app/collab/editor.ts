import type { CollabEditorEvents, RoomEditor } from '@open-pencil/collab'
import { isFigPagePending } from '@open-pencil/core/io/formats/fig'

import type { EditorStore } from '@/app/editor/active-store'
import { documentOf, documentPage, showsStandIn } from '@/app/editor/stand-in'

import { holdEditsForRoom } from './held-edits'

/** A load of the document's own page, which can end while something stands in its place. */
const PAGE_LOADS: ReadonlySet<keyof CollabEditorEvents> = new Set(['page:loading', 'page:loaded'])

/**
 * A tab's editor as its room sees it: the room's document, also while a preview stands in its
 * place, whose own changes are none of the document's. `canEdit` is what the room lets the person
 * do, when its server says so: version history closes the tab to edits for a while, and changes
 * nothing there.
 */
export function collabEditor(store: EditorStore, canEdit?: boolean): RoomEditor {
  const follow: RoomEditor['onEditorEvent'] = store.onEditorEvent
  return {
    get graph() {
      return documentOf(store)
    },
    isReadOnly: () => (canEdit === undefined ? store.state.hostRestrictions.readOnly : !canEdit),
    onEditorEvent: (event, handler) =>
      follow(event, ((...args: Parameters<typeof handler>) => {
        if (PAGE_LOADS.has(event) || !showsStandIn(store)) Reflect.apply(handler, undefined, args)
      }) as typeof handler),
    requestRender: () => store.requestRender(),
    refreshVariables: (scope) => store.refreshVariables(scope, documentOf(store)),
    // A document put back in its place is shown with the settings it has by then.
    refreshDocumentSettings: () => {
      if (!showsStandIn(store)) store.refreshDocumentSettings()
    },
    isPagePending: (pageId) => isFigPagePending(documentOf(store), pageId),
    adoptChanges: (apply) => store.adoptChanges(apply),
    holdEdits: () => holdEditsForRoom(store),
    isEditing: () => store.undo.hasOpenEdit,
    // After the task that ended it, in which another edit can still begin.
    onEditingEnded: (handler) =>
      store.undo.onEditsClosed(() =>
        queueMicrotask(() => {
          if (!store.undo.hasOpenEdit) handler()
        })
      ),
    get currentPageId() {
      return documentPage(store)
    },
    switchPage: (pageId) => store.switchPage(pageId),
    get documentName() {
      return store.state.documentName
    },
    setDocumentName: (name) => {
      store.state.documentName = name
    },
    onDocumentRenamed: (handler) => store.onDocumentRenamed(handler).off
  }
}
