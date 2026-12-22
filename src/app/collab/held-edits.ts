import { holdEdits } from '@open-pencil/core'
import type { SceneGraph } from '@open-pencil/scene-graph'

import type { EditorStore } from '@/app/editor/active-store'

type Recording = ReturnType<typeof holdEdits>

/** Recordings begun before a document's room was there to begin its own. */
const begun = new WeakMap<EditorStore, { graph: SceneGraph; stop: Recording }>()

/** Ends a recording no room will take over, dropping what it holds. */
export function dropHeldEdits(store: EditorStore): void {
  begun.get(store)?.stop()
  begun.delete(store)
}

/**
 * Records what is edited from now until the document's room opens, which takes the recording
 * over. One that runs already goes on, unless another document took the place of its own.
 */
export function beginHoldingEdits(store: EditorStore): void {
  if (begun.get(store)?.graph === store.graph) return
  dropHeldEdits(store)
  begun.set(store, { graph: store.graph, stop: holdEdits(store.graph) })
}

/** The recording begun for the document, for its room to end, or a new one. */
export function takeHeldEdits(store: EditorStore): Recording {
  const recording = begun.get(store)
  begun.delete(store)
  if (recording?.graph === store.graph) return recording.stop
  recording?.stop()
  return holdEdits(store.graph)
}
