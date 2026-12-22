import { IndexeddbPersistence } from 'y-indexeddb'
import * as Y from 'yjs'

import { COLLAB_ACTIONS, type JoinCollabRoom } from '@open-pencil/collab'
import { exportFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import type { EditorStore } from '@/app/editor/session'

import {
  closeAfterTest,
  cloudRoomId,
  forgetSavedCopy,
  heldJoin,
  joinRoom,
  openRoom,
  startRelay,
  until,
  type Relay
} from './cloud'
import { save, settle, showPage, tabReading, type Reader } from './component-tabs'

export const PAGES = ['Cover', 'More'] as const

/** A stored design: Card and Badge on Cover, Six and Seven on More, each 40 by 40. */
export async function storedDesign(): Promise<Uint8Array> {
  await initCodec()
  const graph = new SceneGraph()
  const [cover] = graph.getPages()
  if (!cover) throw new Error('Expected a page')
  graph.updateNode(cover.id, { name: 'Cover' })
  const more = graph.addPage('More')
  for (const [pageId, name] of [
    [cover.id, 'Card'],
    [cover.id, 'Badge'],
    [more.id, 'Six'],
    [more.id, 'Seven']
  ] as const)
    graph.createNode('FRAME', pageId, { name, width: 40, height: 40 })
  return exportFigFile(graph)
}

/** Each page's layers in order, with their sizes. */
export const pagesOf = (graph: SceneGraph) =>
  Object.fromEntries(
    graph
      .getPages()
      .map((page) => [
        page.name,
        graph.getChildren(page.id).map(({ name, width, height }) => `${name} ${width}x${height}`)
      ])
  )

export async function showEveryPage(store: EditorStore) {
  for (const page of store.graph.getPages().toReversed()) await showPage(store, page.name)
  await settle()
}

/** What this device's saved copy of a room holds. */
async function readSavedCopy(roomId: string): Promise<Uint8Array> {
  const doc = new Y.Doc()
  const copy = new IndexeddbPersistence(`op-room-${roomId}`, doc)
  await copy.whenSynced
  const state = Y.encodeStateAsUpdate(doc)
  await copy.destroy()
  return state
}

/** Gives this device a saved copy of a room that holds `state`. */
async function writeSavedCopy(roomId: string, state: Uint8Array) {
  const doc = new Y.Doc()
  const copy = new IndexeddbPersistence(`op-room-${roomId}`, doc)
  await copy.whenSynced
  Y.applyUpdate(doc, state)
  await settle()
  await copy.destroy()
}

/** Grace is the first in the design's room, with only its first page shown, and leaves. */
async function graceVisits(relay: Relay, documentId: string, file: Uint8Array) {
  const store = await tabReading('this thread', file)
  const visit = joinRoom(relay, store, { documentId, name: 'Grace' })
  await until(() => visit.session.roomHasDocument())
  await settle()
  visit.stop()
  visit.session.dispose()
  const roomId = cloudRoomId(documentId)
  const saved = await readSavedCopy(roomId)
  await forgetSavedCopy(roomId)
  return saved
}

/** Ada edits the design in its room, on `pages`, and leaves before anyone saves. */
export async function adaEdits(
  relay: Relay,
  documentId: string,
  file: Uint8Array,
  edit: (graph: SceneGraph) => void,
  { pages = PAGES, epoch = 0 }: { pages?: readonly string[]; epoch?: number } = {}
) {
  const ada = await tabReading('this thread', file)
  const visit = joinRoom(relay, ada, { documentId, name: 'Ada', epoch })
  await until(() => visit.session.roomHasDocument())
  for (const page of pages) await showPage(ada, page)
  await settle()
  edit(ada.graph)
  await settle()
  visit.stop()
  visit.session.dispose()
  await forgetSavedCopy(cloudRoomId(documentId, epoch))
}

/** `join`, with each change of the document the tab sends its room added to `sent`. */
function recordingUpdates(join: JoinCollabRoom, sent: Uint8Array[]): JoinCollabRoom {
  return (roomId) => {
    const transport = join(roomId)
    return {
      ...transport,
      makeAction(namespace) {
        const [send, receive] = transport.makeAction(namespace)
        if (namespace !== COLLAB_ACTIONS.yjsUpdate) return [send, receive]
        return [
          (data, target) => {
            sent.push(data)
            return send(data, target)
          },
          receive
        ]
      }
    }
  }
}

/**
 * Grace opens the design and does `grace` while its room, which holds Ada's unsaved edits, is on
 * its way. Returns her tab, the changes it sent the room, and what everyone sees once the room
 * arrived: her window and her save while she is alone there, then someone who opens the design
 * after her.
 */
export async function graceMeetsRoom(options: {
  reader?: Reader
  /** The design, `storedDesign` unless given. */
  file?: Uint8Array
  /** Grace's device keeps a copy of the room from before Ada came, with Cover alone. */
  visitedBefore?: boolean
  /** The pages Ada shows, whose layers the room then holds. */
  adaShows?: readonly string[]
  /** The page Grace shows before her room opens. */
  shownFirst?: string
  permission?: 'edit' | 'view'
  ada: (graph: SceneGraph) => void
  grace?: (store: EditorStore) => Promise<void> | void
}) {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = options.file ?? (await storedDesign())
  const saved = options.visitedBefore ? await graceVisits(relay, documentId, file) : null
  await adaEdits(relay, documentId, file, options.ada, { pages: options.adaShows })
  if (saved) await writeSavedCopy(cloudRoomId(documentId), saved)
  const grace = await tabReading(options.reader ?? 'this thread', file)
  if (options.shownFirst) await showPage(grace, options.shownFirst)
  await settle()
  const permission = options.permission ?? 'edit'
  const held = heldJoin(relay.join(documentId, 'Grace', permission, 'user'))
  const sent: Uint8Array[] = []
  const room = openCloudDocumentRoom(grace, {
    roomId: cloudRoomId(documentId),
    transport: recordingUpdates(held.join, sent),
    permission
  })
  closeAfterTest(room)
  let answered = false
  room.session.onSynced(() => {
    answered = true
  })
  await options.grace?.(grace)
  await settle()
  held.release()
  await until(() => answered && room.session.hasDocument.value)
  await settle()

  async function seen() {
    await showEveryPage(grace)
    const alone = { window: pagesOf(grace.graph), saved: pagesOf(await save(grace)) }
    const eve = await tabReading('this thread', file)
    const eveRoom = openRoom(relay, eve, { documentId, name: 'Eve' })
    await until(() => eveRoom.session.hasDocument.value && eveRoom.session.roomHasDocument())
    await settle()
    await showEveryPage(eve)
    return { ...alone, newcomer: pagesOf(eve.graph) }
  }
  return { grace, sent, seen }
}

export const everywhere = (pages: Record<string, string[]>) => ({
  window: pages,
  newcomer: pages,
  saved: pages
})
