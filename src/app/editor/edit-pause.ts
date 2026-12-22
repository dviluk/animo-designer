import { createDeferred, type Deferred } from '@open-pencil/std/async'
import { untilAborted } from '@open-pencil/std/timing'

import type { EditorStore } from '@/app/editor/active-store'

/** Who has paused each document's edits, and what waits for them to resume. */
const pauses = new WeakMap<EditorStore, { holders: number; resumed: Deferred<undefined> }>()

/**
 * Pauses a document's edits until the returned function is called: the person's are refused, and
 * agents' wait. Pauses that overlap end with the last one.
 */
export function pauseEdits(store: EditorStore): () => void {
  const pause = pauses.get(store) ?? { holders: 0, resumed: createDeferred<undefined>() }
  pause.holders++
  pauses.set(store, pause)
  store.setEditsPaused(true)
  let held = true
  return () => {
    if (!held) return
    held = false
    pause.holders--
    if (pause.holders > 0) return
    pauses.delete(store)
    store.setEditsPaused(false)
    pause.resumed.resolve(undefined)
  }
}

export const areEditsPaused = (store: EditorStore): boolean => pauses.has(store)

/** Waits until nothing pauses the document's edits; aborting `signal` stops waiting and rejects. */
export async function untilEditsResume(store: EditorStore, signal?: AbortSignal): Promise<void> {
  for (let pause = pauses.get(store); pause; pause = pauses.get(store)) {
    await (signal ? untilAborted(pause.resumed.promise, signal) : pause.resumed.promise)
  }
}
