import { expect, test } from 'bun:test'

import { propertyBinding } from '#fig-tests/helpers/component-props'
import { figArchiveOf } from '#fig-tests/helpers/fig-fixtures'
import { checkpointComponent, restoreComponentCheckpoint } from '#fig/document/component/checkpoint'
import { interpretComponent } from '#fig/instance-overrides/interpret'
import { materializeInstance } from '#fig/instance-overrides/materialize-instance'

import { createFigDocumentSession, figCheckpointRecords } from '@open-pencil/fig'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'
import { keepUsedMainComponents } from '@open-pencil/scene-graph/instances'
import { guid } from '@open-pencil/test-support/fig/guid'

test('checkpoint recovery keeps the effective fill of a swapped instance on a lazy page', async () => {
  const paint = (r: number): NonNullable<NodeChange['fillPaints']> => [
    { type: 'SOLID', color: { r, g: 1 - r, b: 0, a: 1 }, visible: true, opacity: 1 }
  ]
  const records: NodeChange[] = [
    { guid: guid(0), type: 'DOCUMENT' },
    { guid: guid(1), type: 'CANVAS', parentIndex: { guid: guid(0), position: '!' } },
    {
      guid: guid(2),
      type: 'SYMBOL',
      parentIndex: { guid: guid(1), position: '!' },
      fillPaints: paint(1)
    },
    {
      guid: guid(3),
      type: 'SYMBOL',
      parentIndex: { guid: guid(1), position: '"' },
      fillPaints: paint(0)
    },
    {
      guid: guid(4),
      type: 'SYMBOL',
      parentIndex: { guid: guid(1), position: '#' },
      componentPropDefs: [
        { id: guid(90), type: 'INSTANCE_SWAP', initialValue: { guidValue: guid(2) } }
      ]
    },
    {
      guid: guid(5),
      type: 'INSTANCE',
      parentIndex: { guid: guid(4), position: '!' },
      fillPaints: paint(1),
      symbolData: { symbolID: guid(2) },
      ...propertyBinding(guid(90), 'OVERRIDDEN_SYMBOL_ID')
    },
    {
      guid: guid(6),
      type: 'INSTANCE',
      parentIndex: { guid: guid(1), position: '$' },
      symbolData: { symbolID: guid(4) },
      componentPropAssignments: [{ defID: guid(90), value: { guidValue: guid(3) } }]
    }
  ]
  const bytes = await figArchiveOf(records)
  const initial = createFigDocumentSession(bytes)
  const recovered = createFigDocumentSession(
    bytes,
    {},
    { graph: initial.graph, checkpoint: initial.checkpoint() }
  )
  recovered.loadPage('1:1')
  const root = recovered.graph.getNode(new Map(recovered.checkpoint().sources).get('1:6') ?? '')
  if (!root) throw new Error('Missing recovered instance')
  expect(recovered.graph.getChildren(root.id)[0].fills[0].color.g).toBe(1)
})

/**
 * Inner, with a rectangle, and Outer, holding an Inner, on page 1:1; an Outer on 1:4 and a frame on
 * 1:6. A session builds both components for 1:4, then another window in the room deletes Inner
 * after the checkpoint was taken, as the editor deletes a main component its instances still use.
 */
async function innerDeletedAfterItsCheckpoint() {
  const records: NodeChange[] = [
    { guid: guid(0), type: 'DOCUMENT' },
    { guid: guid(1), type: 'CANVAS', parentIndex: { guid: guid(0), position: '!' } },
    { guid: guid(2), type: 'SYMBOL', name: 'Inner', parentIndex: { guid: guid(1), position: '!' } },
    { guid: guid(3), type: 'RECTANGLE', parentIndex: { guid: guid(2), position: '!' } },
    { guid: guid(8), type: 'SYMBOL', name: 'Outer', parentIndex: { guid: guid(1), position: '"' } },
    {
      guid: guid(9),
      type: 'INSTANCE',
      parentIndex: { guid: guid(8), position: '!' },
      symbolData: { symbolID: guid(2) }
    },
    { guid: guid(4), type: 'CANVAS', parentIndex: { guid: guid(0), position: '"' } },
    {
      guid: guid(5),
      type: 'INSTANCE',
      parentIndex: { guid: guid(4), position: '!' },
      symbolData: { symbolID: guid(8) }
    },
    { guid: guid(6), type: 'CANVAS', parentIndex: { guid: guid(0), position: '#' } },
    { guid: guid(7), type: 'FRAME', parentIndex: { guid: guid(6), position: '!' } }
  ]
  const bytes = await figArchiveOf(records)
  const initial = createFigDocumentSession(bytes)
  initial.loadPage('1:4')
  const checkpoint = initial.checkpoint()
  const entry = new Map(checkpoint.components).get('1:2')
  if (!entry) throw new Error('Missing built component')
  const kept = keepUsedMainComponents(initial.graph, [entry.rootId])
  if (!kept.has(entry.rootId)) initial.graph.deleteNode(entry.rootId)
  const resumed = createFigDocumentSession(bytes, {}, { graph: initial.graph, checkpoint })
  return { resumed, entry }
}

const componentsNamed = (graph: SceneGraph, name: string) =>
  [...graph.getAllNodes()].filter((node) => node.type === 'COMPONENT' && node.name === name)

test('a resume goes on past a component deleted since its checkpoint, also inside another, and keeps it on the internal page for its instances', async () => {
  const { resumed } = await innerDeletedAfterItsCheckpoint()
  // Page 1:1 holds Inner's record and Outer, whose Inner answers to the deleted component.
  resumed.loadPage('1:1')
  resumed.loadPage('1:6')
  // As Figma keeps a deleted main component its instances still use (upstream's #2527).
  const inner = componentsNamed(resumed.graph, 'Inner')
  expect(inner).toHaveLength(1)
  expect(resumed.graph.getNode(inner[0]?.parentId ?? '')?.internalOnly).toBe(true)
  expect(componentsNamed(resumed.graph, 'Outer')).toHaveLength(1)
  expect(resumed.loadedPageIds).toEqual(new Set(['1:4', '1:1', '1:6']))
})

test('a component deleted before a resume and brought back by an undo gives an instance on a page loaded later the file’s override', async () => {
  const records = [
    { guid: guid(0), type: 'DOCUMENT' },
    { guid: guid(1), type: 'CANVAS', parentIndex: { guid: guid(0), position: '!' } },
    { guid: guid(2), type: 'SYMBOL', name: 'Inner', parentIndex: { guid: guid(1), position: '!' } },
    {
      guid: guid(3),
      type: 'TEXT',
      parentIndex: { guid: guid(2), position: '!' },
      textData: { characters: 'Default' }
    },
    { guid: guid(4), type: 'CANVAS', parentIndex: { guid: guid(0), position: '"' } },
    {
      guid: guid(5),
      type: 'INSTANCE',
      parentIndex: { guid: guid(4), position: '!' },
      symbolData: { symbolID: guid(2) }
    },
    { guid: guid(6), type: 'CANVAS', parentIndex: { guid: guid(0), position: '#' } },
    {
      guid: guid(7),
      type: 'INSTANCE',
      parentIndex: { guid: guid(6), position: '!' },
      symbolData: {
        symbolID: guid(2),
        symbolOverrides: [{ guidPath: { guids: [guid(3)] }, textData: { characters: 'Override' } }]
      }
    }
  ] as NodeChange[]
  const bytes = await figArchiveOf(records)
  const textOn = (graph: SceneGraph, pageId: string) =>
    graph.getChildren(graph.getChildren(pageId)[0]?.id ?? '')[0]?.text
  const fresh = createFigDocumentSession(bytes)
  fresh.loadPage('1:6')
  expect(textOn(fresh.graph, '1:6')).toBe('Override')

  const initial = createFigDocumentSession(bytes)
  initial.loadPage('1:4')
  const checkpoint = initial.checkpoint()
  const entry = new Map(checkpoint.components).get('1:2')
  if (!entry) throw new Error('Missing built component')
  const { graph } = initial
  const kept: SceneNode[] = []
  const keep = (id: string) => {
    const node = graph.getNode(id)
    if (!node) return
    kept.push(structuredClone(node))
    for (const childId of node.childIds) keep(childId)
  }
  keep(entry.rootId)
  graph.deleteNode(entry.rootId)
  const resumed = createFigDocumentSession(bytes, {}, { graph, checkpoint })
  // An undo brings Inner back under its ids, as the editor's history restores a subtree.
  for (const { parentId, childIds: _childIds, ...node } of kept) {
    graph.createNode(node.type, parentId ?? '', { ...node, id: node.id })
  }
  resumed.loadPage('1:6')
  expect(textOn(resumed.graph, '1:6')).toBe('Override')
})

function setup() {
  const occurrence = interpretComponent(
    [
      { guid: guid(1), type: 'SYMBOL' },
      {
        guid: guid(2),
        type: 'TEXT',
        parentIndex: { guid: guid(1), position: '!' },
        textData: { characters: 'Original' }
      }
    ],
    '1:1'
  )
  const graph = new SceneGraph()
  const materialized = materializeInstance(graph, graph.getPages()[0].id, occurrence, new Map())
  const checkpoint = checkpointComponent({ occurrence, materialized })
  return { graph, occurrence, materialized, checkpoint }
}

test('compact checkpoint reconnects source paths without overwriting live edits', () => {
  const { graph, occurrence, materialized, checkpoint } = setup()
  const child = graph.getChildren(materialized.root.id)[0]
  graph.updateNode(child.id, { text: 'Edited' })
  const restored = restoreComponentCheckpoint(graph, occurrence, structuredClone(checkpoint))
  expect(restored.materialized.nodes.get(occurrence.children[0])).toBe(child)
  expect(child.text).toBe('Edited')
  expect(checkpoint.nodes[1].path).toEqual(['1:2'])
})

for (const corruption of ['missing', 'duplicate', 'path', 'component', 'root'] as const) {
  test(`reports ${corruption} checkpoint handling before graph mutation`, () => {
    const { graph, occurrence, checkpoint } = setup()
    const before = corruption === 'missing' ? null : structuredClone([...graph.nodes])
    if (corruption === 'missing') {
      graph.deleteNode(checkpoint.nodes.at(-1)?.nodeId ?? '')
      checkpoint.nodes.pop()
    }
    if (corruption === 'duplicate') checkpoint.nodes.push(checkpoint.nodes[1])
    if (corruption === 'path') checkpoint.nodes[1].path = ['missing']
    if (corruption === 'component') checkpoint.nodes[1].mainComponentId = 'other'
    if (corruption === 'root') checkpoint.rootId = checkpoint.nodes[1].nodeId
    if (corruption === 'missing')
      expect(() => restoreComponentCheckpoint(graph, occurrence, checkpoint)).not.toThrow()
    else expect(() => restoreComponentCheckpoint(graph, occurrence, checkpoint)).toThrow()
    if (before) expect([...graph.nodes]).toEqual(before)
  })
}
