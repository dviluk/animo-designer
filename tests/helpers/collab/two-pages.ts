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
import { pageNamed, save, settle, showPage, tabReading, type Reader } from './component-tabs'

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
    PAGES.map((page) => [
      page,
      graph
        .getChildren(pageNamed(graph, page))
        .map(({ name, width, height }) => `${name} ${width}x${height}`)
    ])
  )

export async function showEveryPage(store: EditorStore) {
  for (const page of [...PAGES].reverse()) await showPage(store, page)
  await settle()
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
  const file = await storedDesign()
  await adaEdits(relay, documentId, file, options.ada, { pages: options.adaShows })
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

export const everywhere = (pages: Record<(typeof PAGES)[number], string[]>) => ({
  window: pages,
  newcomer: pages,
  saved: pages
})
