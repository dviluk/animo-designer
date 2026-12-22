import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import * as Y from 'yjs'

import type { SceneGraph } from '@open-pencil/scene-graph'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import type { EditorStore } from '@/app/editor/session'

import {
  closeAfterTest,
  cloudRoomId,
  heldJoin,
  openRoom,
  runCleanups,
  startRelay,
  until,
  type Relay
} from '#tests/helpers/collab/cloud'
import { save, settle, showPage, tabReading, topLayer } from '#tests/helpers/collab/component-tabs'
import { pagesOf, showEveryPage, storedDesign } from '#tests/helpers/collab/two-pages'

afterEach(runCleanups)

const NAMES = ['Bob', 'Carol'] as const

type Edit = (graph: SceneGraph) => void
type Edits = readonly [Edit, Edit]

const nothing: Edit = () => undefined
const more = (graph: SceneGraph, name: string) => topLayer(graph, 'More', name)
const resize =
  (name: string, size: { width?: number; height?: number }): Edit =>
  (graph) =>
    graph.updateNode(more(graph, name).id, size)

/** How many peers sent the room a layer called `id`, each with a copy of its own. */
function copiesSent(relay: Relay, documentId: string, id: string): number {
  const saved = relay.rooms.get(`${documentId}:0`)
  const doc = new Y.Doc()
  if (saved?.snapshot) Y.applyUpdate(doc, saved.snapshot)
  for (const update of saved?.updates ?? []) Y.applyUpdate(doc, update)
  let copies = 0
  for (let item = doc.getMap('nodes')._map.get(id) ?? null; item; item = item.left) copies++
  return copies
}

/** Two windows with the design open, each with its room's answer on its way. */
async function twoWindows(relay: Relay, documentId: string, file: Uint8Array, page: string) {
  const windows = []
  for (const name of NAMES) {
    const store = await tabReading('this thread', file)
    await showPage(store, page)
    const held = heldJoin(relay.join(documentId, name, 'edit', 'user'))
    const room = openCloudDocumentRoom(store, {
      roomId: cloudRoomId(documentId),
      transport: held.join,
      permission: 'edit'
    })
    closeAfterTest(room)
    windows.push({ store, held, room })
  }
  await settle()
  return windows
}

/** What everyone has of the design's two pages: each window, its save, and someone who comes later. */
async function seen(relay: Relay, documentId: string, file: Uint8Array, stores: EditorStore[]) {
  await settle()
  await settle()
  const copies = []
  for (const store of stores) {
    await showEveryPage(store)
    copies.push(pagesOf(store.graph), pagesOf(await save(store)))
  }
  const eve = await tabReading('this thread', file)
  const room = openRoom(relay, eve, { documentId, name: 'Eve' })
  await until(() => room.session.hasDocument.value && room.session.roomHasDocument())
  await settle()
  await showEveryPage(eve)
  copies.push(pagesOf(eve.graph))
  return copies
}

type Moment = 'before the room answers' | 'as it opens for editing'

/** Both windows fill the design's empty room, and each is edited before the other's copy arrives. */
async function bothFill(moment: Moment, edits: Edits) {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const windows = await twoWindows(relay, documentId, file, 'More')
  const stores = windows.map(({ store }) => store)
  const six = more(stores[0].graph, 'Six').id
  const edit = () => {
    for (const [index, store] of stores.entries()) edits[index](store.graph)
  }
  if (moment === 'before the room answers') {
    edit()
    await settle()
  }
  for (const { held } of windows) held.release()
  if (moment === 'as it opens for editing') edit()
  const copies = await seen(relay, documentId, file, stores)
  expect(copiesSent(relay, documentId, six)).toBe(2)
  return { copies, windows }
}

/** Both windows show a page the room lacks at once, and each is edited before the other's copy arrives. */
async function bothShow(edits: Edits) {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const windows = await twoWindows(relay, documentId, file, 'Cover')
  const stores = windows.map(({ store }) => store)
  for (const { held, room } of windows) {
    held.release()
    await until(() => room.session.hasDocument.value && room.session.roomHasDocument())
    await settle()
  }
  await Promise.all(stores.map((store) => showPage(store, 'More')))
  const six = more(stores[0].graph, 'Six').id
  await Promise.resolve()
  for (const [index, store] of stores.entries()) edits[index](store.graph)
  const copies = await seen(relay, documentId, file, stores)
  expect(copiesSent(relay, documentId, six)).toBe(2)
  return copies
}

const COVER = ['Card 40x40', 'Badge 40x40']
const everyone = (page: string[]) => Array.from({ length: 5 }, () => ({ Cover: COVER, More: page }))

const EACH = [
  {
    where: 'on one layer',
    edits: [resize('Six', { width: 240 }), resize('Six', { height: 120 })],
    page: ['Six 240x120', 'Seven 40x40']
  },
  {
    where: 'on two layers',
    edits: [resize('Six', { width: 240 }), resize('Seven', { height: 120 })],
    page: ['Six 240x40', 'Seven 40x120']
  }
] satisfies { where: string; edits: Edits; page: string[] }[]

describe('two windows that fill one empty room', () => {
  for (const moment of ['as it opens for editing', 'before the room answers'] as const)
    for (const { where, edits, page } of EACH)
      test(`keep what each edited ${where} ${moment}`, async () => {
        const { copies } = await bothFill(moment, edits)
        expect(copies).toEqual(everyone(page))
      })

  test('end with one value where both edited the same field', async () => {
    const { copies } = await bothFill('as it opens for editing', [
      resize('Six', { width: 240 }),
      resize('Six', { width: 300 })
    ])
    const [first] = copies
    expect(['Six 240x40', 'Six 300x40']).toContain(first.More[0])
    expect(copies).toEqual(everyone([first.More[0], 'Seven 40x40']))
  })

  test('keep a layer moved in one while it was edited in the other', async () => {
    const { copies } = await bothFill('as it opens for editing', [
      (graph) => {
        const { id, parentId } = more(graph, 'Six')
        graph.insertChildAt(id, parentId ?? '', 1)
      },
      resize('Six', { width: 240 })
    ])
    expect(copies).toEqual(everyone(['Seven 40x40', 'Six 240x40']))
  })

  test('hold the design once, unchanged, when nobody edits it', async () => {
    const { copies, windows } = await bothFill('as it opens for editing', [nothing, nothing])
    expect(copies).toEqual(everyone(['Six 40x40', 'Seven 40x40']))
    expect(
      windows.map(({ store, room }) => [store.hasUnsavedChanges(), room.session.saves.unsaved()])
    ).toEqual([
      [false, false],
      [false, false]
    ])
  })
})

test('an edit made before the fill is unsaved, though its window calls itself saved', async () => {
  const relay = await startRelay()
  const windows = await twoWindows(relay, crypto.randomUUID(), await storedDesign(), 'More')
  const { store } = windows[1]
  resize('Six', { width: 240 })(store.graph)
  // As a window does that leaves the saving to another.
  store.markDocumentSaved()
  for (const { held } of windows) held.release()
  await settle()
  expect(windows.map(({ room }) => room.session.saves.unsaved())).toEqual([true, true])
})

describe('two windows that first show one page at once', () => {
  for (const { where, edits, page } of EACH)
    test(`keep what each edited ${where}`, async () => {
      expect(await bothShow(edits)).toEqual(everyone(page))
    })
})
