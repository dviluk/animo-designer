import { expect, test } from 'bun:test'

import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { parseFigFileViaWorker } from '#core/io/formats/fig/read'
import { exportFigFile } from '#core/io/formats/fig/write'
import {
  buildFigUnit,
  createFigPopulationWorker,
  releaseFigPopulationWorker,
  stopFigReaderWorker
} from '#core/kiwi/fig/population/client'

/** Card, a component with a back, on Parts; a Screen frame holding a Card and a dot on Screens. */
async function storedDesign(): Promise<ArrayBuffer> {
  await initCodec()
  const graph = new SceneGraph()
  const parts = graph.addPage('Parts')
  const card = graph.createNode('COMPONENT', parts.id, { name: 'Card', width: 120, height: 80 })
  graph.createNode('RECTANGLE', card.id, { name: 'Back', width: 120, height: 80 })
  const screens = graph.addPage('Screens')
  const screen = graph.createNode('FRAME', screens.id, { name: 'Screen', width: 400, height: 300 })
  graph.createInstance(card.id, screen.id, { name: 'Card here', x: 20, y: 20 })
  graph.createNode('ELLIPSE', screen.id, { name: 'Dot', width: 8, height: 8, x: 200 })
  return (await exportFigFile(graph)).slice().buffer
}

test('a page’s unit built on the worker and, once the worker stops, on this thread is the same, and the open graph stays as it was', async () => {
  const graph = await parseFigFileViaWorker(await storedDesign(), { populate: 'first-page' })
  try {
    const page = graph.getPages().find((candidate) => candidate.name === 'Screens')
    if (!page) throw new Error('Expected the Screens page')
    const key = `page:${page.id}`
    const open = JSON.stringify([...graph.nodes.values()])
    const onWorker = await createFigPopulationWorker(graph)?.buildUnit(key)
    // A stall ends as a stop does: the worker stopped, and the document carries on here.
    stopFigReaderWorker(graph)
    expect(createFigPopulationWorker(graph)).toBeNull()
    const onThisThread = await buildFigUnit(graph, key)

    expect(onWorker?.layers.map((layer) => layer.name).sort()).toEqual([
      'Card here',
      'Dot',
      'Screen'
    ])
    expect(onThisThread).toEqual(onWorker as NonNullable<typeof onWorker>)
    expect(JSON.stringify([...graph.nodes.values()])).toBe(open)
  } finally {
    releaseFigPopulationWorker(graph)
  }
})
