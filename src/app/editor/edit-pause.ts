import { createDeferred, type Deferred } from '@open-pencil/std/async'
import { untilAborted } from '@open-pencil/std/timing'

import type { EditorStore } from '@/app/editor/active-store'
import { showDocument } from '@/app/editor/stand-in'

/** Who has paused each document's edits, and what waits for them to resume. */
const pauses = new WeakMap<EditorStore, { holders: number; resumed: Deferred<undefined> }>()

/**
 * Pauses a document's edits until the returned function is called: the person's are refused, and
 * agents' wait. Pauses that overlap end with the last one.
 */
export function pauseEdits(store: EditorStore): () => void {
  showDocument(store)
  const pause = pauses.get(store) ?? { holders: 0, resumed: createDeferred<undefined>() }
  pause.holders++
  pauses.set(store, pause)
  let held = true
  function resume() {
    if (!held) return
    held = false
    pause.holders--
    if (pause.holders > 0) return
    pauses.delete(store)
    try {
      store.setEditsPaused(false)
    } finally {
      pause.resumed.resolve(undefined)
    }
  }
  try {
    store.setEditsPaused(true)
  } catch (error) {
    // Nobody would hold the pause, so nothing would ever end it.
    resume()
    throw error
  }
  return resume
}

export const areEditsPaused = (store: EditorStore): boolean => pauses.has(store)

/** Waits until nothing pauses the document's edits; aborting `signal` stops waiting and rejects. */
export async function untilEditsResume(store: EditorStore, signal?: AbortSignal): Promise<void> {
  for (let pause = pauses.get(store); pause; pause = pauses.get(store)) {
    await (signal ? untilAborted(pause.resumed.promise, signal) : pause.resumed.promise)
  }
}

/**
 * Saves what someone finished typing: now, or once the document takes edits again. What was typed
 * for a document that was replaced meanwhile goes with it.
 */
export function saveWhenEditable(store: EditorStore, save: () => void): void {
  if (!areEditsPaused(store)) {
    save()
    return
  }
  const { graph } = store
  void untilEditsResume(store).then(() => (store.graph === graph ? save() : undefined))
}
