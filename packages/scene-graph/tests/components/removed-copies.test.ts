import { expect, spyOn, test } from 'bun:test'

import { deriveLayerId, LayerIdCollisionError, SceneGraph } from '@open-pencil/scene-graph'
import { setInstanceOverride } from '@open-pencil/scene-graph/instances/overrides'
import { DEFAULT_HISTORY_LIMIT } from '@open-pencil/scene-graph/undo'

/**
 * A List component whose layer A an instance overrides, deleted, then `edits` other edits that
 * each remove copies of `componentsPerEdit` components, then `beforeReturn`, then A coming back,
 * as undo brings it back, with the same id.
 */
function removeAndRestore(
  edits: number,
  componentsPerEdit = 1,
  beforeReturn: (graph: SceneGraph, page: string, copyId: string) => void = () => undefined
) {
  const graph = new SceneGraph()
  const page = graph.getPages()[0].id
  const list = graph.createNode('COMPONENT', page, { name: 'List' })
  const a = graph.createNode('TEXT', list.id, { name: 'A', text: 'a' })
  const instance = graph.createInstance(list.id, page)
  if (!instance) throw new Error('no instance')
  const [copyId] = instance.childIds
  graph.updateNode(copyId, { text: 'override' })
  setInstanceOverride(instance.instanceOverrides, instance.id, copyId, 'text', 'override')

  graph.deleteNode(a.id)
  graph.syncInstances(list.id)
  expect(instance.childIds).toEqual([])

  const others = Array.from({ length: componentsPerEdit }, () => {
    const other = graph.createNode('COMPONENT', page, { name: 'Other' })
    graph.createInstance(other.id, page)
    return other.id
  })
  for (let i = 0; i < edits; i++) {
    const layers = others.map((id) => graph.createNode('RECTANGLE', id))
    graph.syncInstancesTogether(others)
    for (const layer of layers) graph.deleteNode(layer.id)
    graph.syncInstancesTogether(others)
  }

  beforeReturn(graph, page, copyId)
  graph.createNodeWithId(a.id, 'TEXT', list.id, { name: 'A', text: 'a' })
  graph.syncInstances(list.id)
  return { graph, instance, a, copyId, copy: graph.getChildren(instance.id)[0] }
}

/** Whether the copy came back as it was. */
function restoreAfter(edits: number, componentsPerEdit = 1) {
  const { copy, copyId } = removeAndRestore(edits, componentsPerEdit)
  return { sameCopy: copy.id === copyId, text: copy.text }
}

test('a removed copy comes back with its id and overrides while undo can still reach it', () => {
  expect(restoreAfter(DEFAULT_HISTORY_LIMIT - 1)).toEqual({ sameCopy: true, text: 'override' })
})

test('one edit that syncs several components takes one place in what undo can bring back', () => {
  expect(restoreAfter(DEFAULT_HISTORY_LIMIT - 1, 3)).toEqual({ sameCopy: true, text: 'override' })
})

// A copy's id derives from its instance and the layer it copies, so a fresh copy takes the same id:
// only its overrides tell it from the one undo could have brought back.
test('a removed copy older than the undo history is forgotten, so the layer comes back fresh', () => {
  expect(restoreAfter(DEFAULT_HISTORY_LIMIT)).toEqual({ sameCopy: true, text: 'a' })
})

// A copy a detach freed keeps the id it derived, and a reopen gives the copy deriving it again the
// next one: a sync that brings that copy back takes the same.
test('a forgotten copy that comes back while a layer of its own holds its derived id takes the next one', () => {
  const { graph, instance, a, copyId } = removeAndRestore(
    DEFAULT_HISTORY_LIMIT,
    1,
    (graph, page, id) => {
      graph.createNodeWithId(id, 'TEXT', page, { name: 'Freed', text: 'freed' })
    }
  )

  expect(copyId).toBe(deriveLayerId(['copy', instance.id, a.id]))
  expect(instance.childIds).toEqual([deriveLayerId(['copy', instance.id, a.id, '1'])])
  expect(graph.getNode(copyId)?.name).toBe('Freed')
})

test('a forgotten copy that comes back while a copy in another instance holds its derived id is refused', () => {
  const comeBack = () =>
    removeAndRestore(DEFAULT_HISTORY_LIMIT, 1, (graph, page, id) => {
      const other = graph.createNode('COMPONENT', page, { name: 'Other' })
      const holder = graph.createInstance(other.id, page)
      if (!holder) throw new Error('no instance')
      graph.createNodeWithId(id, 'RECTANGLE', holder.id, { name: 'Copy' })
    })

  const logged = spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    expect(comeBack).toThrow(LayerIdCollisionError)
    expect(String(logged.mock.calls.at(-1)?.[0])).toContain('held by Copy')
  } finally {
    logged.mockRestore()
  }
})
