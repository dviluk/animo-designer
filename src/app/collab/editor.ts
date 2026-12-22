import type { RoomEditor } from '@open-pencil/collab'

import type { EditorStore } from '@/app/editor/active-store'

import { takeHeldEdits } from './held-edits'

/** A tab's editor as its room sees it. */
export function collabEditor(store: EditorStore): RoomEditor {
  return {
    get graph() {
      return store.graph
    },
    isReadOnly: () => store.state.hostRestrictions.readOnly,
    onEditorEvent: store.onEditorEvent,
    requestRender: () => store.requestRender(),
    refreshVariables: (scope) => store.refreshVariables(scope),
    refreshDocumentSettings: () => store.refreshDocumentSettings(),
    isPagePending: (pageId) => store.isPagePending(pageId),
    adoptChanges: (apply) => store.adoptChanges(apply),
    holdEdits: () => takeHeldEdits(store),
    isEditing: () => store.undo.hasOpenEdit,
    // After the task that ended it, in which another edit can still begin.
    onEditingEnded: (handler) =>
      store.undo.onEditsClosed(() =>
        queueMicrotask(() => {
          if (!store.undo.hasOpenEdit) handler()
        })
      ),
    get currentPageId() {
      return store.state.currentPageId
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
