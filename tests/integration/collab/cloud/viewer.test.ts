import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import type { SceneGraph } from '@open-pencil/scene-graph'

import { openRoom, runCleanups, startRelay, until } from '#tests/helpers/collab/cloud'
import { pageNamed, settle, tabReading } from '#tests/helpers/collab/component-tabs'
import { graceMeetsRoom, pagesOf, storedDesign } from '#tests/helpers/collab/two-pages'

afterEach(runCleanups)

const drawOnCover = (graph: SceneGraph) =>
  graph.createNode('FRAME', pageNamed(graph, 'Cover'), { name: 'Drawn', width: 80, height: 40 })

const COVER_WITH_DRAWN = ['Card 40x40', 'Badge 40x40', 'Drawn 80x40']

describe('someone who may only view a design', () => {
  test('sees a layer drawn before they joined, and sends nothing', async () => {
    const { grace, sent } = await graceMeetsRoom({ permission: 'view', ada: drawOnCover })
    expect(pagesOf(grace.graph).Cover).toEqual(COVER_WITH_DRAWN)
    expect(sent).toHaveLength(0)
  })

  test('sees a layer someone draws while they look', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const file = await storedDesign()
    const ada = await tabReading('this thread', file)
    const adaRoom = openRoom(relay, ada, { documentId, name: 'Ada' })
    await until(() => adaRoom.session.roomHasDocument())
    const grace = await tabReading('this thread', file)
    const room = openRoom(relay, grace, { documentId, name: 'Grace', permission: 'view' })
    await until(() => room.session.roomHasDocument() && room.session.peers.value.length > 0)
    await settle()

    drawOnCover(ada.graph)
    await settle()

    expect(pagesOf(grace.graph).Cover).toEqual(COVER_WITH_DRAWN)
  })

  test('keeps a page shown before the room opened, which the room lacks, and sends none of it', async () => {
    const { grace, sent } = await graceMeetsRoom({
      adaShows: ['Cover'],
      shownFirst: 'More',
      permission: 'view',
      ada: drawOnCover
    })
    expect(pagesOf(grace.graph)).toEqual({
      Cover: COVER_WITH_DRAWN,
      More: ['Six 40x40', 'Seven 40x40']
    })
    expect(sent).toHaveLength(0)
  })
})
