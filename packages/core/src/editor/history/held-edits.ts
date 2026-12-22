import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'

import {
  captureNode,
  documentChangeFromStates,
  isEmptyDocumentChange,
  lineage,
  type DocumentChange
} from './document-change'
import { applyDocumentChange } from './restore'

/** Edits made on one copy of a document, to put on top of another copy that takes its place. */
export interface HeldEdits {
  /** The layers the edits added, which stay in the graph while the rest is undone. */
  readonly created: ReadonlySet<string>
  /** Puts what the edits changed, moved, or removed back as it was before them. */
  undo(): void
  /**
   * Puts the edits back over what the graph holds by now: only what each one changed, so another
   * field, or another layer's place, keeps what it took meanwhile, and an edit of a layer that is
   * gone does nothing.
   */
  redo(): void
}

/**
 * Records every edit of `graph` until the returned function ends the recording, which gives
 * nothing when the edits left the document as it was. Unlike an undo step, it spans edits, undone
 * and redone ones among them. What the document's file or a collaborator brings is not an edit.
 */
export function holdEdits(graph: SceneGraph): () => HeldEdits | null {
  const before = new Map<string, SceneNode>()
  const created = new Set<string>()
  const placed = new Set<string>()
  const isEdit = () =>
    !graph.isApplyingImportedState && !graph.isApplyingDerivedLayout && !graph.isApplyingPeerChanges

  /** Copies a layer and its ancestors, whose override maps the graph writes into in place. */
  function capture(node: SceneNode) {
    if (!isEdit()) return
    for (const layer of lineage(graph.nodes, node.id)) {
      if (before.has(layer.id) || created.has(layer.id)) return
      if (layer !== node && layer.type === 'CANVAS') return
      before.set(layer.id, captureNode(layer))
    }
  }
  const place = (id: string) => {
    if (isEdit()) placed.add(id)
  }
  const unobserve = graph.observeNodeChanges({
    before: capture,
    previewed: capture,
    created: (node) => {
      // A removed layer that an undo brings back is the document's, not a new one.
      if (isEdit() && !before.has(node.id)) created.add(node.id)
    }
  })
  const unbind = graph.onNodeEvents({
    created: (node) => place(node.id),
    reparented: place,
    reordered: place
  })

  return () => {
    unobserve()
    unbind()
    // The document node's own data does not travel with the layers.
    before.delete(graph.rootId)
    const kept = new Set([...created].filter((id) => graph.getNode(id) !== undefined))
    const recorded = documentChangeFromStates(graph, graph.rootId, before, kept, placed)
    if (isEmptyDocumentChange(recorded)) return null
    const change: DocumentChange = { ...recorded, created: [] }
    return {
      created: kept,
      undo: () => applyDocumentChange(graph, change, 'before'),
      redo: () => applyDocumentChange(graph, change, 'after')
    }
  }
}
