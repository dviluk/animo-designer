import { expect, test } from 'bun:test'

import { populationPort } from '#core-tests/helpers/fig/population-worker'

import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'

import { createPopulationWorkerClient } from '#core/kiwi/fig/population/client'

function pageWithLayers(count: number) {
  const source = new SceneGraph()
  const page = source.addPage('Loaded')
  const layers = Array.from({ length: count }, (_, index) =>
    structuredClone(source.createNode('RECTANGLE', page.id, { name: `Layer ${index}` }))
  )
  const graph = new SceneGraph()
  const target = graph.addPage('Loaded')
  const moved = layers.map((layer): SceneNode => ({ ...layer, parentId: target.id }))
  return { graph, page: target, layers: moved }
}

// A page load reaches the graph whole or not at all: its pieces wait for the worker's answer.
test('a page that arrives in pieces gains them all at once, with its answer', async () => {
  const { graph, page, layers } = pageWithLayers(4)
  const worker = populationPort()
  const client = createPopulationWorkerClient(graph, worker.worker, worker.port)
  try {
    const pending = client.populate(page.id)
    const { requestId, baseRevision } = worker.request()
    worker.send({ type: 'population-chunk', requestId, created: layers.slice(0, 2) })
    expect(graph.getChildren(page.id)).toHaveLength(0)
    worker.send({ type: 'population-chunk', requestId, created: layers.slice(2) })
    expect(graph.getChildren(page.id)).toHaveLength(0)
    worker.send({
      type: 'population-result',
      requestId,
      baseRevision,
      populated: true,
      delta: {
        created: [],
        updated: [[page.id, { childIds: layers.map((layer) => layer.id) }]],
        deleted: [],
        populatedRootIds: [page.id]
      }
    })
    expect(await pending).toBe(true)
    expect(graph.getChildren(page.id).map((node) => node.name)).toEqual(
      layers.map((layer) => layer.name)
    )
  } finally {
    client.terminate()
  }
})

test('a page load that fails after some pieces leaves none of its layers', async () => {
  const { graph, page, layers } = pageWithLayers(2)
  const worker = populationPort()
  const client = createPopulationWorkerClient(graph, worker.worker, worker.port)
  try {
    const pending = client.populate(page.id)
    const { requestId } = worker.request()
    worker.send({ type: 'population-chunk', requestId, created: layers.slice(0, 1) })
    worker.send({ type: 'population-error', requestId, error: 'Worker failed' })
    expect(await pending).toBeNull()
    expect(graph.getChildren(page.id)).toEqual([])
    expect(graph.getNode(layers[0].id)).toBeUndefined()
  } finally {
    client.terminate()
  }
})

test('a page load that fails keeps a layer added on its page meanwhile where it was put', async () => {
  const { graph, page, layers } = pageWithLayers(1)
  const frame = { ...layers[0], type: 'FRAME' as const, x: 40, y: 30 }
  const worker = populationPort()
  const client = createPopulationWorkerClient(graph, worker.worker, worker.port)
  try {
    const pending = client.populate(page.id)
    const { requestId } = worker.request()
    worker.send({ type: 'population-chunk', requestId, created: [frame] })
    const added = graph.createNode('RECTANGLE', page.id, { name: 'Added', x: 5, y: 5 })
    worker.send({ type: 'population-error', requestId, error: 'Worker failed' })
    expect(await pending).toBeNull()
    expect(graph.getNode(frame.id)).toBeUndefined()
    expect(graph.getChildren(page.id).map((node) => node.id)).toEqual([added.id])
    expect(graph.getAbsolutePosition(added.id)).toEqual({ x: 5, y: 5 })
  } finally {
    client.terminate()
  }
})

test('edits made while a page loads stay as they were made when its layers arrive', async () => {
  const { graph, page, layers } = pageWithLayers(2)
  const other = graph.createNode('FRAME', page.id, { name: 'Other' })
  const worker = populationPort()
  const client = createPopulationWorkerClient(graph, worker.worker, worker.port)
  try {
    const pending = client.populate(page.id)
    const { requestId, baseRevision } = worker.request()
    worker.send({ type: 'population-chunk', requestId, created: layers })
    graph.updateNode(other.id, { name: 'Renamed' })
    const mine = graph.createNode('RECTANGLE', page.id, { name: 'Mine' })
    worker.send({
      type: 'population-result',
      requestId,
      baseRevision,
      populated: true,
      delta: {
        created: [],
        updated: [
          [page.id, { childIds: [other.id, ...layers.map((layer) => layer.id)] }],
          [other.id, { name: 'Other' }]
        ],
        deleted: [],
        populatedRootIds: [page.id]
      }
    })
    expect(await pending).toBe(true)
    expect(graph.getNode(other.id)?.name).toBe('Renamed')
    expect(page.childIds).toEqual([other.id, mine.id, ...layers.map((layer) => layer.id)])
  } finally {
    client.terminate()
  }
})
