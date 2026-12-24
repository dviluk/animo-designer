import type { SceneGraph } from '@open-pencil/scene-graph'

import type { EditorStore } from '@/app/editor/active-store'
import { shownDocument } from '@/app/storage/shown'

/** What an editor shows in place of its document, as a preview of typed HTML/CSS does. */
interface StandIn {
  shown: SceneGraph
  document: SceneGraph
  /** Shows the document again. */
  putBack: () => void
  /** Makes what is shown the document's content, as an edit of it. */
  keep: () => void
}

const standIns = new WeakMap<EditorStore, StandIn>()

/** The editor's stand-in while it shows it; a document opened over it, such as a restored version, ends it. */
function standInOf(store: EditorStore): StandIn | undefined {
  const standIn = standIns.get(store)
  return standIn?.shown === store.graph ? standIn : undefined
}

/** Records what the editor shows in place of its document, or with null that it shows none. */
export function setStandIn(store: EditorStore, standIn: StandIn | null): void {
  if (standIn) standIns.set(store, standIn)
  else standIns.delete(store)
}

/** The editor's document, also while something else stands in its place. */
export const documentOf = (store: EditorStore): SceneGraph =>
  standInOf(store)?.document ?? store.graph

/**
 * Shows the editor's document again if something else stands in its place. Whoever deals with the
 * document itself, as a tab that joins or leaves its room does, calls this first. A document never
 * stored as the one the tab is on was saved for the first time as its stand-in, which it keeps:
 * what is under it is what the person started from, not something they saved.
 */
export function showDocument(store: EditorStore): void {
  const standIn = standInOf(store)
  if (!standIn) return
  const stored = store.getStorageBinding()
  if (stored && !shownDocument(standIn.document, stored.documentId)) standIn.keep()
  else standIn.putBack()
}
