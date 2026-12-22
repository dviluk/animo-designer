import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import { createDeferred } from '@open-pencil/std/async'

import { closeVersionHistory, openVersionHistory } from '@/app/cloud/versions/history'

import { runCleanups } from '#tests/helpers/collab/cloud'
import {
  pageNamed,
  READERS,
  settle,
  showPage,
  topLayer
} from '#tests/helpers/collab/component-tabs'
import { everywhere, graceMeetsRoom } from '#tests/helpers/collab/two-pages'

afterEach(runCleanups)

describe('an edit made while the room is on its way keeps what the room holds unsaved', () => {
  for (const reader of READERS) {
    test(`a rename leaves the layer's other fields as the room has them, on ${reader}`, async () => {
      const { seen } = await graceMeetsRoom({
        reader,
        ada(graph) {
          graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 })
          graph.updateNode(topLayer(graph, 'More', 'Seven').id, { width: 240 })
        },
        async grace(store) {
          store.graph.updateNode(topLayer(store.graph, 'Cover', 'Card').id, { name: 'Card new' })
          await showPage(store, 'More')
          await settle()
          store.graph.updateNode(topLayer(store.graph, 'More', 'Seven').id, { name: 'Seven new' })
        }
      })
      expect(await seen()).toEqual(
        everywhere({
          Cover: ['Card new 240x40', 'Badge 40x40'],
          More: ['Six 40x40', 'Seven new 240x40']
        })
      )
    })
  }

  test('undone once the room arrived, it puts back its own field and nothing else', async () => {
    const { grace, seen } = await graceMeetsRoom({
      ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
      grace: (store) =>
        store.updateNodeWithUndo(topLayer(store.graph, 'Cover', 'Card').id, { name: 'Card new' })
    })
    grace.undoAction()
    await settle()
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Card 240x40', 'Badge 40x40'], More: ['Six 40x40', 'Seven 40x40'] })
    )
  })

  test('undone before the room arrived, it changes nothing there', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
      grace(store) {
        store.updateNodeWithUndo(topLayer(store.graph, 'Cover', 'Card').id, { width: 90 })
        store.undoAction()
      }
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Card 240x40', 'Badge 40x40'], More: ['Six 40x40', 'Seven 40x40'] })
    )
  })

  test('a rename leaves the layer where someone moved it', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) =>
        graph.reparentNode(topLayer(graph, 'Cover', 'Card').id, pageNamed(graph, 'More')),
      grace: (store) =>
        store.graph.updateNode(topLayer(store.graph, 'Cover', 'Card').id, { name: 'Card new' })
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Badge 40x40'], More: ['Six 40x40', 'Seven 40x40', 'Card new 40x40'] })
    )
  })

  test('a move takes the layer along as the room has it', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
      async grace(store) {
        await showPage(store, 'More')
        await settle()
        store.graph.reparentNode(
          topLayer(store.graph, 'Cover', 'Card').id,
          pageNamed(store.graph, 'More')
        )
      }
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Badge 40x40'], More: ['Six 40x40', 'Seven 40x40', 'Card 240x40'] })
    )
  })

  test('a deletion takes that layer alone', async () => {
    const { seen } = await graceMeetsRoom({
      ada(graph) {
        graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 })
        graph.updateNode(topLayer(graph, 'Cover', 'Badge').id, { width: 240 })
      },
      grace: (store) => store.graph.deleteNode(topLayer(store.graph, 'Cover', 'Card').id)
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Badge 240x40'], More: ['Six 40x40', 'Seven 40x40'] })
    )
  })

  test('a rename of a layer someone deleted leaves it deleted', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.deleteNode(topLayer(graph, 'Cover', 'Card').id),
      grace: (store) =>
        store.graph.updateNode(topLayer(store.graph, 'Cover', 'Card').id, { name: 'Card new' })
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Badge 40x40'], More: ['Six 40x40', 'Seven 40x40'] })
    )
  })

  test('a layer drawn in a frame someone deleted goes to its page', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.deleteNode(topLayer(graph, 'Cover', 'Card').id),
      grace(store) {
        const card = topLayer(store.graph, 'Cover', 'Card').id
        store.graph.createNode('FRAME', card, { name: 'New', width: 70, height: 30 })
      }
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Badge 40x40', 'New 70x30'], More: ['Six 40x40', 'Seven 40x40'] })
    )
  })

  test('a layer drawn on a page read meanwhile, in a frame someone deleted, goes to its page', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.deleteNode(topLayer(graph, 'More', 'Six').id),
      async grace(store) {
        await showPage(store, 'More')
        await settle()
        const six = topLayer(store.graph, 'More', 'Six').id
        store.graph.createNode('FRAME', six, { name: 'New', width: 70, height: 30 })
      }
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Card 40x40', 'Badge 40x40'], More: ['Seven 40x40', 'New 70x30'] })
    )
  })

  test('a layer drawn on a page someone deleted goes to the first page left', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.deleteNode(pageNamed(graph, 'More')),
      async grace(store) {
        await showPage(store, 'More')
        await settle()
        const more = pageNamed(store.graph, 'More')
        store.graph.createNode('FRAME', more, { name: 'New', width: 70, height: 30 })
      }
    })
    expect(await seen()).toEqual(everywhere({ Cover: ['Card 40x40', 'Badge 40x40', 'New 70x30'] }))
  })

  for (const fails of [false, true]) {
    test(`an edit still under way when the room answers is ${fails ? 'rolled back whole when it fails' : 'undone whole once it ended'}`, async () => {
      const ending = createDeferred<undefined>()
      let edit: Promise<unknown> = Promise.resolve()
      const { grace, seen } = await graceMeetsRoom({
        ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
        grace(store) {
          const { graph } = store
          edit = store
            .recordEditAsync({ label: 'Agent' }, async () => {
              graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { name: 'Card new' })
              graph.createNode('FRAME', pageNamed(graph, 'Cover'), { name: 'New' })
              graph.deleteNode(topLayer(graph, 'Cover', 'Badge').id)
              await ending.promise
              if (fails) throw new Error('The agent failed')
            })
            .catch(() => undefined)
        }
      })
      ending.resolve(undefined)
      await edit
      await settle()
      if (!fails) grace.undoAction()
      await settle()
      expect(await seen()).toEqual(
        everywhere({ Cover: ['Card 240x40', 'Badge 40x40'], More: ['Six 40x40', 'Seven 40x40'] })
      )
    })
  }

  test('a layer it creates arrives whole, where it was put', async () => {
    const { seen } = await graceMeetsRoom({
      ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
      grace(store) {
        const cover = pageNamed(store.graph, 'Cover')
        const { id } = store.graph.createNode('FRAME', cover, {
          name: 'New',
          width: 70,
          height: 30
        })
        store.graph.insertChildAt(id, cover, 1)
      }
    })
    expect(await seen()).toEqual(
      everywhere({
        Cover: ['Card 240x40', 'New 70x30', 'Badge 40x40'],
        More: ['Six 40x40', 'Seven 40x40']
      })
    )
  })

  test('a page only read meanwhile takes the room’s copy', async () => {
    const { seen } = await graceMeetsRoom({
      ada(graph) {
        graph.updateNode(topLayer(graph, 'More', 'Seven').id, { width: 240 })
        graph.deleteNode(topLayer(graph, 'More', 'Six').id)
      },
      grace: (store) => showPage(store, 'More')
    })
    expect(await seen()).toEqual(
      everywhere({ Cover: ['Card 40x40', 'Badge 40x40'], More: ['Seven 240x40'] })
    )
  })
})

test('version history open as the room answers keeps what was edited meanwhile', async () => {
  const { grace, seen } = await graceMeetsRoom({
    ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
    grace(store) {
      store.updateNodeWithUndo(topLayer(store.graph, 'Cover', 'Card').id, { name: 'Card new' })
      openVersionHistory(store)
    }
  })
  closeVersionHistory(grace)
  expect(await seen()).toEqual(
    everywhere({
      Cover: ['Card new 240x40', 'Badge 40x40'],
      More: ['Six 40x40', 'Seven 40x40']
    })
  )
})
