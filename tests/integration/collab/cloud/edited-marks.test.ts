import 'fake-indexeddb/auto'
import { afterEach, expect, test } from 'bun:test'

import type { JoinCollabRoom } from '@open-pencil/collab'
import type { SceneGraph } from '@open-pencil/scene-graph'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import type { EditorStore } from '@/app/editor/session'

import {
  closeAfterTest,
  cloudRoomId,
  openRoom,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import { save, settle, tabReading, topLayer } from '#tests/helpers/collab/component-tabs'
import { showEveryPage, storedDesign } from '#tests/helpers/collab/two-pages'

afterEach(runCleanups)

/** `join` over a connection that can go down: what is sent either way then waits until it is back. */
function breakableJoin(join: JoinCollabRoom) {
  let down = false
  const waiting: (() => void)[] = []
  const pass = (deliver: () => void) => {
    if (down) waiting.push(deliver)
    else deliver()
  }
  const breakable: JoinCollabRoom = (roomId) => {
    const transport = join(roomId)
    return {
      ...transport,
      makeAction(namespace) {
        const [send, receive] = transport.makeAction(namespace)
        return [
          (data, target) => pass(() => void send(data, target)),
          (handler) => receive((data, peerId) => pass(() => handler(data, peerId)))
        ]
      }
    }
  }
  return {
    join: breakable,
    goDown() {
      down = true
    },
    comeBack() {
      down = false
      for (const deliver of waiting.splice(0)) deliver()
    }
  }
}

const card = (graph: SceneGraph) => topLayer(graph, 'Cover', 'Card')
const badge = (graph: SceneGraph) => topLayer(graph, 'Cover', 'Badge')

/** Bob and Ann with one design open in its room, over a connection of Ann's that can go down. */
async function bobAndAnn() {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const bob = await tabReading('this thread', file)
  const bobRoom = openRoom(relay, bob, { documentId, name: 'Bob' })
  await until(() => bobRoom.session.roomHasDocument())
  await settle()
  const ann = await tabReading('this thread', file)
  const line = breakableJoin(relay.join(documentId, 'Ann', 'edit', 'user'))
  const annRoom = openCloudDocumentRoom(ann, {
    roomId: cloudRoomId(documentId),
    transport: line.join,
    permission: 'edit'
  })
  closeAfterTest(annRoom)
  await until(() => annRoom.session.hasDocument.value && annRoom.session.roomHasDocument())
  await settle()

  /** Bob, Ann, and Eve, who opens the design once they are done. */
  async function everyone() {
    await settle()
    const eve = await tabReading('this thread', file)
    const eveRoom = openRoom(relay, eve, { documentId, name: 'Eve' })
    await until(() => eveRoom.session.hasDocument.value && eveRoom.session.roomHasDocument())
    await settle()
    const stores = [bob, ann, eve]
    for (const store of stores) await showEveryPage(store)
    return stores
  }
  return { bob, ann, line, everyone }
}

// A save writes a layer's size, and its place, as the file had them unless each is marked edited.
const widen = ({ graph }: EditorStore) => graph.updateNode(card(graph).id, { width: 240 })
const move = ({ graph }: EditorStore) => graph.updateNode(card(graph).id, { x: 300 })

const MEANWHILE: Record<
  string,
  (room: Awaited<ReturnType<typeof bobAndAnn>>) => Promise<void> | void
> = {
  'one after the other': async ({ bob, ann }) => {
    widen(bob)
    await settle()
    move(ann)
  },
  'at the same moment': ({ bob, ann }) => {
    widen(bob)
    move(ann)
  },
  'while one of them is offline': async ({ bob, ann, line }) => {
    line.goDown()
    widen(bob)
    move(ann)
    await settle()
    line.comeBack()
  }
}

for (const [when, edit] of Object.entries(MEANWHILE))
  test(`every save keeps what two people edited on one layer ${when}`, async () => {
    const room = await bobAndAnn()
    await edit(room)
    const seen = []
    for (const store of await room.everyone())
      for (const { x, width } of [card(store.graph), card(await save(store))])
        seen.push({ x, width })
    expect(seen).toEqual(Array.from({ length: 6 }, () => ({ x: 300, width: 240 })))
  })

test('every save keeps an edit made while someone else’s edit of the layer is undone', async () => {
  const { bob, ann, line, everyone } = await bobAndAnn()
  const moveAndBack = async (store: EditorStore, id: string) => {
    store.updateNodeWithUndo(id, { x: 300 })
    await settle()
    store.undoAction()
  }
  line.goDown()
  // Each undoes where the other edits: the room keeps the marks of one of them on both layers.
  widen(bob)
  ann.graph.updateNode(badge(ann.graph).id, { width: 240 })
  await moveAndBack(ann, card(ann.graph).id)
  await moveAndBack(bob, badge(bob.graph).id)
  await settle()
  line.comeBack()
  const seen = []
  for (const store of await everyone())
    for (const graph of [store.graph, await save(store)])
      seen.push([card(graph).width, badge(graph).width])
  expect(seen).toEqual(Array.from({ length: 6 }, () => [240, 240]))
})

test('an edit someone undid leaves no mark in any window', async () => {
  const { bob, ann, everyone } = await bobAndAnn()
  bob.updateNodeWithUndo(card(bob.graph).id, { width: 240 })
  await settle()
  expect(card(ann.graph).source.editedFields).toEqual(['width'])
  bob.undoAction()
  await settle()
  ann.graph.updateNode(card(ann.graph).id, { opacity: 0.5 })
  const marks = (await everyone()).map((store) => card(store.graph).source.editedFields)
  expect(marks).toEqual(Array.from({ length: 3 }, () => ['opacity']))
})

test('a peer’s layout of a layer it edited is marked nowhere, and every save has one size', async () => {
  const { bob, everyone } = await bobAndAnn()
  const { graph } = bob
  graph.updateNode(badge(graph).id, { opacity: 0.5 })
  await settle()
  graph.applyDerivedLayoutDuring(() =>
    graph.withLayoutMutations(() => graph.updateNode(badge(graph).id, { height: 48 }))
  )
  const seen = []
  for (const store of await everyone())
    seen.push([badge(store.graph).source.editedFields, badge(await save(store)).height])
  expect(seen).toEqual(Array.from({ length: 3 }, () => [['opacity'], 40]))
})

test('a layer nobody edited stays unmarked where a peer’s layout of it arrives', async () => {
  const { bob, everyone } = await bobAndAnn()
  const { graph } = bob
  graph.applyDerivedLayoutDuring(() =>
    graph.withLayoutMutations(() => graph.updateNode(badge(graph).id, { height: 48 }))
  )
  const layers = (await everyone()).map((store) => badge(store.graph))
  expect(layers.map(({ height, source }) => ({ height, marks: source.editedFields }))).toEqual(
    Array.from({ length: 3 }, () => ({ height: 48, marks: [] }))
  )
})
