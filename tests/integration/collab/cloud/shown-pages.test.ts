import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import type { SceneGraph } from '@open-pencil/scene-graph'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'

import {
  closeAfterTest,
  cloudRoomId,
  heldJoin,
  joinRoom,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import {
  pageNamed,
  save,
  settle,
  showPage,
  tabReading,
  topLayer
} from '#tests/helpers/collab/component-tabs'
import {
  adaEdits,
  everywhere,
  graceMeetsRoom,
  PAGES,
  pagesOf,
  storedDesign
} from '#tests/helpers/collab/two-pages'

afterEach(runCleanups)

const widenCard = (graph: SceneGraph) =>
  graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 })

/** Ada showed Cover alone, so the room lacks More, which Grace shows before her room opens. */
const ROOM_WITHOUT_MORE = { adaShows: ['Cover'], shownFirst: 'More', ada: widenCard }

const WHOLE = { Cover: ['Card 240x40', 'Badge 40x40'], More: ['Six 40x40', 'Seven 40x40'] }

/**
 * Bob and Carol both show More, and then join a room their design moved to at the same moment.
 * `seeded` has Ada there before them, with Cover alone. Returns what each window shows and saves.
 */
async function rejoinTogether(seeded: boolean) {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const names = ['Bob', 'Carol']
  const stores = []
  const visits = []
  for (const name of names) {
    const store = await tabReading('this thread', file)
    const visit = joinRoom(relay, store, { documentId, name })
    await until(() => visit.session.roomHasDocument() && visit.session.hasDocument.value)
    await showPage(store, 'More')
    await settle()
    stores.push(store)
    visits.push(visit)
  }
  for (const visit of visits) {
    visit.stop()
    visit.session.dispose()
  }
  if (seeded) await adaEdits(relay, documentId, file, widenCard, { pages: ['Cover'], epoch: 1 })
  const joins = stores.map((store, index) => {
    const held = heldJoin(relay.join(documentId, names[index], 'edit', 'user', 1))
    const room = openCloudDocumentRoom(store, {
      roomId: cloudRoomId(documentId, 1),
      transport: held.join,
      permission: 'edit'
    })
    closeAfterTest(room)
    return { held, room }
  })
  await settle()
  for (const { held } of joins) held.release()
  await until(() =>
    joins.every(({ room }) => room.session.roomHasDocument() && room.session.hasDocument.value)
  )
  await settle()
  const seen = []
  for (const store of stores)
    seen.push({ window: pagesOf(store.graph), saved: pagesOf(await save(store)) })
  return seen
}

describe('a page shown before the room opened', () => {
  test('stays whole where the room lacks it, with nothing edited', async () => {
    const { seen } = await graceMeetsRoom(ROOM_WITHOUT_MORE)
    expect(await seen()).toEqual(everywhere(WHOLE))
  })

  for (const page of PAGES) {
    test(`stays whole where the room lacks it, after a rename on ${page} meanwhile`, async () => {
      const { seen } = await graceMeetsRoom({
        ...ROOM_WITHOUT_MORE,
        grace(store) {
          const [layer] = store.graph.getChildren(pageNamed(store.graph, page))
          store.graph.updateNode(layer.id, { name: 'New' })
        }
      })
      expect(await seen()).toEqual(
        everywhere({
          Cover: [page === 'Cover' ? 'New 240x40' : 'Card 240x40', 'Badge 40x40'],
          More: [page === 'More' ? 'New 40x40' : 'Six 40x40', 'Seven 40x40']
        })
      )
    })
  }

  test('takes the room’s copy where the room holds it, and sends nothing', async () => {
    const { sent, seen } = await graceMeetsRoom({
      shownFirst: 'More',
      ada: (graph) => graph.updateNode(topLayer(graph, 'More', 'Seven').id, { width: 240 })
    })
    expect(sent).toHaveLength(0)
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Card 40x40', 'Badge 40x40'], More: ['Six 40x40', 'Seven 240x40'] })
    )
  })

  for (const seeded of [false, true]) {
    const room = seeded ? 'a room that lacks it' : 'an empty room'
    test(`stands once when two windows showing it join ${room} at the same moment`, async () => {
      const card = seeded ? 'Card 240x40' : 'Card 40x40'
      const pages = { ...WHOLE, Cover: [card, 'Badge 40x40'] }
      const both = { window: pages, saved: pages }
      expect(await rejoinTogether(seeded)).toEqual([both, both])
    })
  }
})
