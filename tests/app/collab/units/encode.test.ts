import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import * as Y from 'yjs'

import { encodeUnit, TREE_FORMAT, type EncodedUnit } from '@open-pencil/collab'
import {
  buildFigUnit,
  exportFigFile,
  populateFigPage,
  stopFigReaderWorker
} from '@open-pencil/core/io/formats/fig'
import { DOCUMENT_UNIT } from '@open-pencil/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'
import { fractionalPosition } from '@open-pencil/scene-graph/order-keys'
import { variant, variantSet } from '@open-pencil/test-support/fig/library-variants'

import { parseFigFileViaWorker } from '#core/io/formats/fig/read'
import {
  createFigPopulationWorker,
  releaseFigPopulationWorker
} from '#core/kiwi/fig/population/client'
import { loadReaderVariants } from '#core/kiwi/fig/session/document-state'

interface StoredDesign {
  bytes: ArrayBuffer
  screens: string
  variants: string[]
}

/**
 * Card and a Button set of two variants on Parts; on Screens a frame holding a Card, a Button and
 * a dot; on More a frame holding another Card; a Theme collection with one colour.
 */
async function storedDesign(): Promise<StoredDesign> {
  await initCodec()
  const graph = new SceneGraph()
  const parts = graph.addPage('Parts')
  const card = graph.createNode('COMPONENT', parts.id, { name: 'Card', width: 120, height: 80 })
  graph.createNode('RECTANGLE', card.id, { name: 'Back', width: 120, height: 80 })
  const button = variantSet(graph, parts.id, 'Button', 'State')
  const on = variant(graph, button.id, 'State', 'On', 0)
  const off = variant(graph, button.id, 'State', 'Off', 120)
  const screens = graph.addPage('Screens')
  const screen = graph.createNode('FRAME', screens.id, { name: 'Screen', width: 400, height: 300 })
  graph.createInstance(card.id, screen.id, { name: 'Card here', x: 20, y: 20 })
  graph.createInstance(off.id, screen.id, { name: 'Button here', x: 20, y: 200 })
  graph.createNode('ELLIPSE', screen.id, { name: 'Dot', width: 8, height: 8, x: 200 })
  const more = graph.addPage('More')
  const other = graph.createNode('FRAME', more.id, { name: 'Other', width: 300, height: 200 })
  graph.createInstance(card.id, other.id, { name: 'Card there' })
  const theme = graph.createCollection('Theme')
  graph.createVariable('Accent', 'COLOR', theme.id, { r: 1, g: 0.4, b: 0, a: 1 })
  const bytes = (await exportFigFile(graph)).slice().buffer
  return { bytes, screens: screens.id, variants: [on.id, off.id] }
}

type Thread = 'in the worker' | 'on this thread'

/**
 * A window on the stored design, from its own copy of the bytes, which the open hands to the
 * worker; on this thread, its reader worker is stopped as it opens.
 */
async function openWindow(bytes: ArrayBuffer, thread: Thread, windows: SceneGraph[]) {
  const graph = await parseFigFileViaWorker(bytes.slice(0), { populate: 'first-page' })
  windows.push(graph)
  if (thread === 'on this thread') stopFigReaderWorker(graph)
  return graph
}

async function loadPage(graph: SceneGraph, name: string): Promise<void> {
  const page = graph.getPages().find((candidate) => candidate.name === name)
  if (!page) throw new Error(`Expected the ${name} page`)
  const onWorker = await createFigPopulationWorker(graph)?.populate(page.id)
  if (onWorker === null || onWorker === undefined) populateFigPage(graph, page.id)
  expect(graph.getChildren(page.id).length).toBeGreaterThan(0)
}

function named(graph: SceneGraph, name: string): SceneNode {
  const node = [...graph.getAllNodes()].find((candidate) => candidate.name === name)
  if (!node) throw new Error(`Expected the layer ${name}`)
  return node
}

/** What a window does before its units are built; the graph returned builds them. */
type History = (
  graph: SceneGraph,
  design: StoredDesign,
  open: (bytes: ArrayBuffer) => Promise<SceneGraph>
) => Promise<SceneGraph>

const histories: Record<string, History> = {
  'its pages loaded in order': async (graph) => {
    for (const name of ['Parts', 'Screens', 'More']) await loadPage(graph, name)
    return graph
  },
  'its pages loaded in the opposite order': async (graph) => {
    for (const name of ['More', 'Screens', 'Parts']) await loadPage(graph, name)
    return graph
  },
  'a component edited before the load': async (graph) => {
    await loadPage(graph, 'Parts')
    graph.updateNode(named(graph, 'Back').id, { name: 'Back edited', width: 90 })
    await loadPage(graph, 'Screens')
    return graph
  },
  'an instance detached before the load': async (graph) => {
    await loadPage(graph, 'More')
    graph.detachInstance(named(graph, 'Card there').id)
    await loadPage(graph, 'Screens')
    return graph
  },
  'the variants loaded first': async (graph, design) => {
    const loaded =
      (await createFigPopulationWorker(graph)?.loadComponents(design.variants)) ??
      loadReaderVariants(graph, design.variants)
    expect(loaded).toBe(true)
    await loadPage(graph, 'Screens')
    return graph
  },
  'a save that touched neither, reopened': async (graph, _design, open) => {
    await loadPage(graph, 'More')
    graph.updateNode(named(graph, 'Other').id, { name: 'Other renamed' })
    return open((await exportFigFile(graph)).slice().buffer)
  }
}

async function encodedUnits(graph: SceneGraph, screens: string) {
  const units: Record<string, EncodedUnit> = {}
  for (const key of [`page:${screens}`, DOCUMENT_UNIT]) {
    const build = await buildFigUnit(graph, key)
    const root = build.layers.find((layer) => build.placements.get(layer.id)?.parentId === null)
    const meta = root ? { treeFormat: TREE_FORMAT, root: root.id } : {}
    units[key] = encodeUnit(build, meta)
  }
  return units
}

const digest = (unit: EncodedUnit) =>
  `${unit.clientId} ${createHash('sha256').update(unit.update).digest('hex')}`

test('one page’s unit and the document’s unit are the same bytes in every window, whatever it loaded, edited or saved before, in the worker and on this thread', async () => {
  const design = await storedDesign()
  const windows: SceneGraph[] = []
  try {
    const reference = await encodedUnits(
      await openWindow(design.bytes, 'in the worker', windows),
      design.screens
    )
    const expected: Record<string, string> = {}
    const seen: Record<string, string> = {}
    for (const [history, run] of Object.entries(histories)) {
      for (const thread of ['in the worker', 'on this thread'] as const) {
        const open = (bytes: ArrayBuffer) => openWindow(bytes, thread, windows)
        const graph = await run(await open(design.bytes), design, open)
        const units = await encodedUnits(graph, design.screens)
        for (const [key, unit] of Object.entries(units)) {
          expected[`${key}, ${history}, ${thread}`] = digest(reference[key])
          seen[`${key}, ${history}, ${thread}`] = digest(unit)
        }
      }
    }
    expect(seen).toEqual(expected)

    // The page's unit read back: its own client, the tree from the file, no copies and no clock.
    const page = reference[`page:${design.screens}`]
    expect(page.clientId).toBeGreaterThan(2 ** 32)
    expect(page.clientId).toBeLessThan(2 ** 53)
    const room = new Y.Doc()
    Y.applyUpdateV2(room, page.update)
    expect([...room.store.clients.keys()]).toEqual([page.clientId])
    const nodes = room.getMap<Y.Map<unknown>>('nodes')
    const tree = Object.fromEntries(
      [...nodes.values()].map((ynode) => [
        ynode.get('name'),
        {
          parents: (ynode.get('parents') as Y.Map<number>).toJSON(),
          orderKey: ynode.get('orderKey'),
          page: ynode.get('page')
        }
      ])
    )
    const screen = [...nodes.entries()].find(([, ynode]) => ynode.get('name') === 'Screen')?.[0]
    const placed = (parent: string, index: number) => ({
      parents: { [parent]: 0 },
      orderKey: fractionalPosition(index),
      page: design.screens
    })
    expect(tree).toEqual({
      Screen: placed(design.screens, 0),
      'Card here': placed(screen ?? '', 0),
      'Button here': placed(screen ?? '', 1),
      Dot: placed(screen ?? '', 2)
    })
    expect(room.getMap('meta').size).toBe(0)

    // The document's unit read back: its variables, its settings, its meta, and no clock.
    const document = new Y.Doc()
    Y.applyUpdateV2(document, reference[DOCUMENT_UNIT].update)
    expect(document.getMap('variables').size).toBe(1)
    expect(document.getMap('collections').size).toBe(1)
    expect(document.getMap('documentSettings').toJSON()).toEqual({
      colorSpace: expect.any(String),
      documentKind: 'design'
    })
    expect([...document.getMap('meta').keys()].toSorted()).toEqual(['root', 'treeFormat'])
  } finally {
    for (const graph of windows) releaseFigPopulationWorker(graph)
  }
})
