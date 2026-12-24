import { useIntervalFn } from '@vueuse/core'
import { shallowRef } from 'vue'

import type { SceneGraph } from '@open-pencil/scene-graph'
import { DEADLINE_MS, SECOND_MS } from '@open-pencil/std/timing'

import { beginHoldingEdits } from '@/app/collab/held-edits'
import { pauseEdits } from '@/app/editor/edit-pause'
import type { EditorStore } from '@/app/editor/session'
import { documentOf } from '@/app/editor/stand-in'
import { getLocalCanvasStore } from '@/app/storage/local-store'
import { onTabDocumentReplaced } from '@/app/tabs/open/show'

/** Tabs whose room has kept them waiting for a while, for the status beside the name. */
export const cloudRoomsAwaited = shallowRef<ReadonlySet<EditorStore>>(new Set())

/** How long a wait goes unsaid, so a room that answers soon changes nothing on screen. */
const UNSAID_MS = SECOND_MS
const TICK_MS = SECOND_MS / 4
/**
 * The most one tick counts for. A window at work, as while it lays out a large page, hears
 * nothing from its room, so that time is not the room's.
 */
const MAX_TICK_MS = SECOND_MS
/** How long a room has to answer: longer once its relay is known to be at work on it. */
const ANSWER_MS = DEADLINE_MS.request
const GREETED_ANSWER_MS = 2 * ANSWER_MS

export interface RoomWait {
  /**
   * Gives the room its time to answer, from the first call. A room that takes longer leaves the
   * document open for editing without it. Until then the wait lasts until it is ended.
   */
  startClock(): void
  /**
   * Says whether the room's relay is there. It greets a tab before it loads the room, which takes
   * it several seconds for a large one, so a room it has greeted for gets longer to answer. Once
   * it leaves, the shorter time counts again, from the clock's start.
   */
  setRelayPresent(present: boolean): void
  /** Ends the wait: the room answered, or this document has none. */
  end(): void
  /**
   * Ends the wait since the server can't be asked for a room now, as once the person signed out.
   * The tab waits again once it can.
   */
  endOutOfReach(): void
}

/** The document each tab last waited for a room with. */
const waited = new WeakMap<EditorStore, SceneGraph>()

/** Whether the tab has waited for a room with the document it shows, whatever came of it. */
export const hasAwaitedRoom = (store: EditorStore): boolean =>
  waited.get(store) === documentOf(store)

/** A tab nobody sees ticks as seldom as once a minute, so all the time between counts there. */
const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

function setAwaited(store: EditorStore, awaited: boolean) {
  if (cloudRoomsAwaited.value.has(store) === awaited) return
  const next = new Set(cloudRoomsAwaited.value)
  if (awaited) next.add(store)
  else next.delete(store)
  cloudRoomsAwaited.value = next
}

/**
 * Pauses a tab's edits until its document's room says what it holds. An edit made on the file's
 * copy would have to be put on top of what others changed since, which can't always be done. What
 * is edited all the same, once the room has had its time, is held for the room.
 */
export function awaitRoom(
  store: EditorStore,
  {
    answerMs = ANSWER_MS,
    greetedAnswerMs = GREETED_ANSWER_MS
  }: { answerMs?: number; greetedAnswerMs?: number } = {}
): RoomWait {
  // First, so an edit the pause ends stays with the room or document it was made in.
  const resume = pauseEdits(store)
  beginHoldingEdits(store)
  waited.set(store, documentOf(store))
  let clocked = false
  let limit = answerMs
  let elapsed = 0
  let ticked = performance.now()
  const clock = useIntervalFn(
    () => {
      const now = performance.now()
      elapsed += isHidden() ? now - ticked : Math.min(now - ticked, MAX_TICK_MS)
      ticked = now
      if (isOver()) end()
      else if (elapsed >= UNSAID_MS) setAwaited(store, true)
    },
    TICK_MS,
    { immediate: false }
  )
  clock.resume()

  function isOver() {
    return clocked && elapsed >= limit
  }

  function end() {
    clock.pause()
    setAwaited(store, false)
    resume()
  }

  return {
    startClock() {
      if (clocked) return
      // Reading a newer version replaces the document while the tab waits. Any other has its recording already,
      // which its room may have taken over: a second one would hold edits the room knows.
      if (!hasAwaitedRoom(store)) {
        beginHoldingEdits(store)
        waited.set(store, documentOf(store))
      }
      clocked = true
      elapsed = 0
      ticked = performance.now()
    },
    setRelayPresent(present) {
      limit = present ? greetedAnswerMs : answerMs
      if (isOver()) end()
    },
    end,
    endOutOfReach() {
      waited.delete(store)
      end()
    }
  }
}

/**
 * Runs `read`, which has the tab show another version of its document, and returns the wait for
 * that version's room in place of `earlier`, with the tab's edits paused throughout. The room's
 * time counts from when the version is in: showing it waits for a canvas, and a tab nobody looks
 * at may have none for long, while agents wait to edit. A read that fails ends the wait.
 */
export async function awaitRoomAfter(
  store: EditorStore,
  earlier: RoomWait | undefined,
  read: () => Promise<void>
): Promise<RoomWait> {
  const wait = awaitRoom(store)
  earlier?.end()
  const { off } = onTabDocumentReplaced((replaced) => {
    if (replaced === store) wait.startClock()
  })
  try {
    await read()
    return wait
  } catch (error) {
    wait.end()
    throw error
  } finally {
    off()
  }
}

/**
 * Whether the server has the document already, so its room may hold what others changed. A new
 * design's first upload creates it there, and until then it is only this tab's.
 */
async function isOnServer(documentId: string): Promise<boolean> {
  const meta = await getLocalCanvasStore()
    .getMeta(documentId)
    .catch(() => null)
  return Boolean(meta?.remoteRevision)
}

/**
 * The wait of a tab about to ask for its room's ticket, its clock started: the one `begun`
 * already, or a new one the first time the tab meets a room with this document.
 */
export async function waitForTicket(
  store: EditorStore,
  documentId: string,
  begun: RoomWait | undefined
): Promise<RoomWait | undefined> {
  const starts = !begun && !hasAwaitedRoom(store) && (await isOnServer(documentId))
  const wait = starts ? awaitRoom(store) : begun
  wait?.startClock()
  return wait
}
