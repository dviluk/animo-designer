import * as Y from 'yjs'

import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import type { CollabRoomTransport, JoinCollabRoom } from '@/app/collab/transport'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

import { startTestRelay, type SavedRooms } from '#tests/helpers/collab/relay-server'

export type Relay = Awaited<ReturnType<typeof startTestRelay>>

type RoomOptions = Parameters<typeof openCloudDocumentRoom>[1]

/** What a test opened, undone in reverse once it ends; `runCleanups` belongs in `afterEach`. */
export const cleanups: (() => Promise<void> | void)[] = []

/** Counts finished tests, so a wait left over from one stops when it ends. */
let finishedTests = 0

/** Undoes what the finished test opened, last first. */
export async function runCleanups() {
  finishedTests++
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}

/**
 * Waits until `condition` holds, checking every 2 ms; the test's own timeout ends the wait, so a
 * busy machine slows the test down instead of failing it.
 */
export async function until(condition: () => boolean): Promise<void> {
  const test = finishedTests
  while (!condition()) {
    if (finishedTests !== test) throw new Error('The test ended before the condition held')
    await new Promise((resolve) => {
      setTimeout(resolve, 2)
    })
  }
}

/** A Cloud relay that stops once the test ends, holding the `rooms` an earlier one saved. */
export async function startRelay(rooms?: SavedRooms) {
  const relay = await startTestRelay(rooms)
  cleanups.push(() => relay.close())
  return relay
}

/** The names of the layers the relay saved for a document's first room. */
export function savedLayerNames(relay: Relay, documentId: string): string[] {
  const saved = relay.rooms.get(`${documentId}:0`)
  if (!saved) return []
  const doc = new Y.Doc()
  if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot)
  for (const update of saved.updates) Y.applyUpdate(doc, update)
  return [...doc.getMap<Y.Map<unknown>>('nodes').values()].map((node) => String(node.get('name')))
}

/** The room of a Cloud document at `epoch`, its first unless a restore moved it on. */
export const cloudRoomId = (documentId: string, epoch = 0) => `cloud:${documentId}:${epoch}`

/**
 * Opens `store`'s Cloud document room through `relay` as a signed-in `name`, editing unless
 * `permission` says otherwise, at the first epoch unless `epoch` names a later one; the caller
 * closes it.
 */
export function joinRoom(
  relay: Relay,
  store: EditorStore,
  {
    documentId,
    name,
    permission = 'edit',
    epoch = 0,
    ...options
  }: Omit<RoomOptions, 'roomId' | 'transport' | 'permission'> & {
    documentId: string
    name: string
    permission?: RoomOptions['permission']
    epoch?: number
  }
) {
  return openCloudDocumentRoom(store, {
    roomId: cloudRoomId(documentId, epoch),
    transport: relay.join(documentId, name, permission, 'user', epoch),
    permission,
    ...options
  })
}

/**
 * `join`, with all the room sends the tab held until `release`, as a room still on its way; what the
 * tab sends goes out at once.
 */
export function heldJoin(join: JoinCollabRoom) {
  let holding = true
  const held: (() => void)[] = []
  return {
    join: (roomId: string): CollabRoomTransport => {
      const transport = join(roomId)
      return {
        ...transport,
        makeAction(namespace) {
          const [send, receive] = transport.makeAction(namespace)
          return [
            send,
            (handler) =>
              receive((data, peerId) => {
                if (holding) held.push(() => handler(data, peerId))
                else handler(data, peerId)
              })
          ]
        }
      }
    },
    release() {
      holding = false
      for (const deliver of held.splice(0)) deliver()
    }
  }
}

/** Forgets this device's saved copy of a room, as on a device that never opened it. */
export async function forgetSavedCopy(roomId: string) {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(`op-room-${roomId}`)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

/** Leaves `room` once the test ends. */
export function closeAfterTest(room: ReturnType<typeof openCloudDocumentRoom>) {
  cleanups.push(() => {
    room.stop()
    room.session.dispose()
  })
}

/** `joinRoom`, left once the test ends. */
export function openRoom(
  relay: Relay,
  store: EditorStore,
  options: Parameters<typeof joinRoom>[2]
) {
  const room = joinRoom(relay, store, options)
  closeAfterTest(room)
  return room
}

/** Tabs that each opened the same stored file, which gives each its own root. */
export async function openedCopies(count: number) {
  await initCodec()
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  if (!page) throw new Error('Expected a page')
  graph.createNode('RECTANGLE', page.id, { name: 'Card' })
  const bytes = await exportFigFile(graph)
  const stores = []
  for (let index = 0; index < count; index++) {
    const store = createEditorStore(await parseFigFile(Uint8Array.from(bytes).buffer))
    cleanups.push(() => store.preparationController.dispose())
    stores.push(store)
  }
  return stores
}

/** Two tabs that opened the same stored file. */
export async function openedTwice() {
  const [first, second] = await openedCopies(2)
  if (!first || !second) throw new Error('Expected two tabs')
  return [first, second] as const
}
