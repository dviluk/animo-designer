import { holdEdits } from '@open-pencil/core'
import type { SceneGraph } from '@open-pencil/scene-graph'

import type { EditorStore } from '@/app/editor/active-store'
import { documentOf, showDocument } from '@/app/editor/stand-in'

type Recording = ReturnType<typeof holdEdits>

/** What is recorded of each document until a room of its own answers. */
const begun = new WeakMap<EditorStore, { graph: SceneGraph; stop: Recording }>()

/** Ends a recording no room will take over, dropping what it holds. Whether it held an edit. */
export function dropHeldEdits(store: EditorStore): boolean {
  const held = begun.get(store)?.stop() ?? null
  begun.delete(store)
  return held !== null
}

/**
 * Records what is edited from now until the document's room answers. A recording that runs already
 * goes on, unless another document took the place of its own; a preview shown over it is none.
 */
export function beginHoldingEdits(store: EditorStore): void {
  const graph = documentOf(store)
  if (begun.get(store)?.graph === graph) return
  dropHeldEdits(store)
  begun.set(store, { graph, stop: holdEdits(graph) })
}

/**
 * The document's recording, for its room to end once it answers. A room left before that leaves it
 * running, for the room that comes next.
 */
export function holdEditsForRoom(store: EditorStore): Recording {
  beginHoldingEdits(store)
  const recording = begun.get(store)
  return () => {
    // The room's answer goes into the document, not into a preview shown over it.
    showDocument(store)
    if (!recording || begun.get(store) !== recording) return null
    begun.delete(store)
    return recording.stop()
  }
}
