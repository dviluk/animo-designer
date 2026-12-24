import { shallowReactive } from 'vue'

import type { Editor } from '@open-pencil/core'
import type { SceneGraph } from '@open-pencil/scene-graph'

import type { EditorStore } from '@/app/editor/active-store'
import { shownDocument } from '@/app/storage/shown'

/** What an editor shows in place of its document, as a preview of typed HTML/CSS does. */
interface StandIn {
  document: SceneGraph
  /** The page the document was on. */
  pageId: string
  /** The newest step of the document's history, which is set aside meanwhile. */
  newestStep: string | undefined
  /** Shows the document again. */
  putBack: () => void
  /** Makes what is shown the document's content, as an edit of it. */
  keep: () => void
}

/** What stands in for a document, by that document, while it does. Reactive, for a tab's own mark. */
const standIns = shallowReactive(new WeakMap<SceneGraph, StandIn>())
/** The document each thing shown in place of one stands for, for as long as it is around. */
const documents = new WeakMap<SceneGraph, SceneGraph>()

/**
 * Records that `shown` is about to stand in for a document. Before it is shown, so that what the
 * editor says as it swaps the two, such as that its history was cleared, is no news of the document.
 */
export function coverDocument(shown: SceneGraph, standIn: StandIn): void {
  documents.set(shown, standIn.document)
  standIns.set(standIn.document, standIn)
}

/** Records that nothing stands in for `document` any more, once it is back with its history. */
export function uncoverDocument(document: SceneGraph): void {
  standIns.delete(document)
}

/** The document `shown` is, or stands in for. */
export const documentUnder = (shown: SceneGraph): SceneGraph => documents.get(shown) ?? shown

/** The editor's document, also while something else stands in its place. */
export const documentOf = (editor: { readonly graph: SceneGraph }): SceneGraph =>
  documentUnder(editor.graph)

/** A document opened over a stand-in, such as a restored version, has none of its own. */
const standInOf = (editor: { readonly graph: SceneGraph }) => standIns.get(documentOf(editor))

/**
 * Whether something stands in the place of the editor's document. It is no change of the document,
 * so no save holds it, but it goes with the document as that is closed or replaced: whoever gives
 * a document up asks this beside its unsaved changes.
 */
export const showsStandIn = (editor: { readonly graph: SceneGraph }): boolean =>
  standInOf(editor) !== undefined

/** The page `pageId` of `document`, or its first one where that page is gone. */
export const pageStillIn = (document: SceneGraph, pageId: string): string =>
  document.getNode(pageId) ? pageId : (document.getPages()[0]?.id ?? document.rootId)

/**
 * The page the editor's document is on. The page in view can be one that is gone, until the editor
 * has moved to another; its room watches for that.
 */
export function documentPage(editor: {
  readonly graph: SceneGraph
  readonly state: { currentPageId: string }
}): string {
  const standIn = standInOf(editor)
  return standIn ? pageStillIn(standIn.document, standIn.pageId) : editor.state.currentPageId
}

/** The newest step of the document's history. */
export function documentStep(editor: Pick<Editor, 'graph' | 'undo'>): string | undefined {
  const standIn = standInOf(editor)
  return standIn ? standIn.newestStep : editor.undo.peekUndo()?.id
}

/** Makes what stands in the document's place its content, as an edit of it. */
export function keepStandIn(editor: { readonly graph: SceneGraph }): void {
  standInOf(editor)?.keep()
}

/** Whether only this device has the tab's document so far, so that its first room is still to come. */
function awaitsFirstRoom(store: EditorStore, document: SceneGraph): boolean {
  const stored = store.getStorageBinding()
  if (!stored) return false
  const known = shownDocument(document, stored.documentId)
  if (!known) return true
  return known.revision === null && known.roomEpoch === null && known.local !== null
}

/**
 * Shows the editor's document again if something else stands in its place. Whoever deals with the
 * document itself, as a tab that joins or leaves its room does, calls this first. A new document
 * on its way to its first room keeps what is shown, as an edit: no version of it that someone
 * else has can take its place, and the person goes on with what they see.
 */
export function showDocument(store: EditorStore): void {
  const standIn = standInOf(store)
  if (!standIn) return
  if (awaitsFirstRoom(store, standIn.document)) standIn.keep()
  else standIn.putBack()
}
