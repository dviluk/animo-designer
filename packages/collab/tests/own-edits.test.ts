import { describe, expect, test } from 'bun:test'

import { createOwnEdits } from '#collab/own-edits'
import * as Y from 'yjs'

import { SceneGraph } from '@open-pencil/scene-graph'
import { createDefaultSourceMetadata } from '@open-pencil/scene-graph/node-defaults'

const LAYER = 'layer'

type Nodes = Y.Map<Y.Map<unknown>>

const marked = (...editedFields: string[]) => ({ ...createDefaultSourceMetadata(), editedFields })

/** A peer that sent its own copy of one layer; the copy of a peer with a higher client ID stays. */
function peer(clientID: number) {
  const doc = new Y.Doc()
  doc.clientID = clientID
  const nodes: Nodes = doc.getMap('nodes')
  const send = (fields: Record<string, unknown>) =>
    nodes.set(LAYER, new Y.Map(Object.entries({ ...fields, parents: new Y.Map([['page', 0]]) })))
  return { doc, nodes, send }
}

/** What `graph` is told of its lost layers as `doc` takes in all that `other` holds. */
function lostTo(own: ReturnType<typeof peer>, other: Y.Doc, edit: (ynode: Y.Map<unknown>) => void) {
  const graph = new SceneGraph()
  const pageId = graph.getPages()[0].id
  graph.createNode('FRAME', pageId, { name: 'Badge' })
  graph.createNodeWithId(LAYER, 'FRAME', pageId, { width: 240, height: 40, opacity: 1 })
  const edits = createOwnEdits()
  own.doc.transact((transaction) => {
    const ynode = own.nodes.get(LAYER)
    if (ynode) edit(ynode)
    edits.record(transaction, own.nodes, [LAYER])
  })
  const lost: unknown[][] = []
  own.nodes.observeDeep((events) => {
    lost.push(edits.lostIn(events, graph, own.nodes))
  })
  Y.applyUpdate(own.doc, Y.encodeStateAsUpdate(other))
  return { lost: lost.flat(), pageId }
}

describe('a layer two peers each sent', () => {
  test('gives back the fields edited here, one set back to its default among them', () => {
    const own = peer(1)
    own.send({ width: 40, height: 40, opacity: 0.5 })
    const other = peer(2)
    other.send({ width: 40, height: 40, opacity: 0.5 })
    const { lost } = lostTo(own, other.doc, (ynode) => {
      ynode.set('width', 240)
      ynode.delete('opacity')
    })
    expect(lost).toEqual([{ id: LAYER, fields: { width: 240, opacity: 1 }, place: null }])
  })

  test('gives back where the layer was put', () => {
    const own = peer(1)
    own.send({ width: 240 })
    const other = peer(2)
    other.send({ width: 240 })
    const { lost, pageId } = lostTo(own, other.doc, (ynode) => {
      const parents = ynode.get('parents')
      if (parents instanceof Y.Map) parents.set('frame', 1)
    })
    expect(lost).toEqual([{ id: LAYER, fields: {}, place: { parentId: pageId, index: 1 } }])
  })

  test('leaves what was edited in the copy that stays, and gives back the rest', () => {
    const own = peer(1)
    own.send({ width: 40, opacity: 0.5 })
    const other = peer(2)
    other.send({ width: 300, opacity: 0.5, orderKey: 'a0', source: marked('width') })
    other.nodes.get(LAYER)?.set('orderKey', 'a1')
    const { lost } = lostTo(own, other.doc, (ynode) => {
      ynode.set('width', 240)
      ynode.set('opacity', 1)
      ynode.set('orderKey', 'a2')
    })
    expect(lost).toEqual([{ id: LAYER, fields: { opacity: 1 }, place: null }])
  })

  test('gives back nothing where nobody edited it here, or where the copy from here stays', () => {
    for (const [clientID, edit] of [
      [1, () => undefined],
      [3, (ynode: Y.Map<unknown>) => void ynode.set('width', 240)]
    ] as const) {
      const own = peer(clientID)
      own.send({ width: 40 })
      const other = peer(2)
      other.send({ width: 40 })
      expect(lostTo(own, other.doc, edit).lost).toEqual([])
    }
  })
})

test('a layer a peer deleted and brought back keeps what that peer gave it', () => {
  const own = peer(1)
  own.send({ width: 40 })
  const graph = new SceneGraph()
  graph.createNodeWithId(LAYER, 'FRAME', graph.getPages()[0].id, { width: 240 })
  const edits = createOwnEdits()
  own.doc.transact((transaction) => {
    own.nodes.get(LAYER)?.set('width', 240)
    edits.record(transaction, own.nodes, [LAYER])
  })
  const other = peer(2)
  Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(own.doc))
  other.nodes.delete(LAYER)
  other.send({ width: 300 })
  const actions: string[] = []
  const lost: unknown[][] = []
  own.nodes.observeDeep((events) => {
    for (const { action } of events[0].changes.keys.values()) actions.push(action)
    lost.push(edits.lostIn(events, graph, own.nodes))
  })
  Y.applyUpdate(own.doc, Y.encodeStateAsUpdate(other.doc))
  expect(actions).toEqual(['update'])
  expect(lost).toEqual([[]])
})

describe('the marks of edited fields two peers wrote on one layer', () => {
  /** What the first of two peers is told it lost, as it takes in what the second wrote. */
  function lostMarks(second: (other: ReturnType<typeof peer>, seen: () => void) => void) {
    const own = peer(1)
    own.send({ width: 40, source: marked() })
    const other = peer(2)
    Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(own.doc))
    const graph = new SceneGraph()
    graph.createNodeWithId(LAYER, 'FRAME', graph.getPages()[0].id, { width: 240 })
    graph.updateNode(LAYER, { source: marked('width') })
    const edits = createOwnEdits()
    own.doc.transact((transaction) => {
      own.nodes.get(LAYER)?.set('width', 240)
      own.nodes.get(LAYER)?.set('source', marked('width'))
      edits.record(transaction, own.nodes, [LAYER])
    })
    second(other, () => Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(own.doc)))
    const lost: unknown[][] = []
    own.nodes.observeDeep((events) => {
      lost.push(edits.lostIn(events, graph, own.nodes))
    })
    Y.applyUpdate(own.doc, Y.encodeStateAsUpdate(other.doc))
    return lost.flat()
  }

  const mark = (other: ReturnType<typeof peer>, ...fields: string[]) =>
    void other.nodes.get(LAYER)?.set('source', marked(...fields))

  test('come back beside those written at the same moment, an undone edit’s empty ones too', () => {
    for (const [theirs, both] of [
      [['x'], ['x', 'width']],
      [[], ['width']]
    ])
      expect(lostMarks((other) => mark(other, ...theirs))).toEqual([
        { id: LAYER, fields: { source: marked(...both) }, place: null }
      ])
  })

  test('stay cleared by a peer that had seen them', () => {
    const cleared = lostMarks((other, seen) => {
      seen()
      mark(other)
    })
    expect(cleared).toEqual([])
  })
})
