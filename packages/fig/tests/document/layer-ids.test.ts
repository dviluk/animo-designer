import { expect, spyOn, test } from 'bun:test'

import { materializeReader } from '#fig/document/materialize'
import { createDocumentReader } from '#fig/document/read'
import { DEFAULT_SLOT_CONTENT } from '#fig/instance-overrides/types'

import { materializeDocument } from '@open-pencil/fig'
import type { GUID } from '@open-pencil/kiwi/fig'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { deriveLayerId, LayerIdCollisionError } from '@open-pencil/scene-graph'
import { guid } from '@open-pencil/test-support/fig/guid'

const DOCUMENT = { sessionID: 0, localID: 0 }

test('layers are created under their records’ GUIDs, and copies in instances under their place’s', () => {
  const changes: NodeChange[] = [
    { guid: DOCUMENT, type: 'DOCUMENT' },
    {
      guid: guid(1),
      type: 'CANVAS',
      name: 'Design',
      parentIndex: { guid: DOCUMENT, position: '!' }
    },
    { guid: guid(2), type: 'SYMBOL', parentIndex: { guid: guid(1), position: '!' } },
    {
      guid: guid(3),
      type: 'TEXT',
      parentIndex: { guid: guid(2), position: '!' },
      textData: { characters: 'Label' }
    },
    {
      guid: guid(4),
      type: 'INSTANCE',
      parentIndex: { guid: guid(1), position: '"' },
      symbolData: { symbolID: guid(2) }
    }
  ]
  const { graph } = materializeDocument(changes)
  expect(graph.rootId).toBe('0:0')
  expect(graph.getPages().map((page) => page.id)).toEqual(['1:1'])
  expect(graph.getNode('1:2')?.type).toBe('COMPONENT')
  expect(graph.getNode('1:3')?.parentId).toBe('1:2')
  expect(graph.getNode('1:3')?.componentId).toBeNull()
  expect(graph.getNode('1:4')?.componentId).toBe('1:2')
  const [copy] = graph.getChildren('1:4')
  expect(copy.text).toBe('Label')
  // The fork's id for a copy, derived from its instance and the component layer it copies; upstream
  // names it `I1:4;1:3`.
  expect(copy.id).toBe(deriveLayerId(['copy', '1:4', '1:3']))
})

test('copies in instances are named alike whichever pages are read', () => {
  const changes: NodeChange[] = [
    { guid: DOCUMENT, type: 'DOCUMENT' },
    {
      guid: guid(1),
      type: 'CANVAS',
      name: 'Components',
      parentIndex: { guid: DOCUMENT, position: '!' }
    },
    { guid: guid(2), type: 'SYMBOL', parentIndex: { guid: guid(1), position: '!' } },
    { guid: guid(5), type: 'FRAME', parentIndex: { guid: guid(2), position: '!' } },
    {
      guid: guid(3),
      type: 'TEXT',
      parentIndex: { guid: guid(5), position: '!' },
      textData: { characters: 'Label' }
    },
    { guid: guid(6), type: 'SYMBOL', parentIndex: { guid: guid(1), position: '"' } },
    {
      guid: guid(7),
      type: 'INSTANCE',
      parentIndex: { guid: guid(6), position: '!' },
      symbolData: { symbolID: guid(2) }
    },
    {
      guid: guid(10),
      type: 'CANVAS',
      name: 'Screens',
      parentIndex: { guid: DOCUMENT, position: '"' }
    },
    {
      guid: guid(11),
      type: 'INSTANCE',
      parentIndex: { guid: guid(10), position: '!' },
      symbolData: { symbolID: guid(2) }
    },
    {
      guid: guid(12),
      type: 'INSTANCE',
      parentIndex: { guid: guid(10), position: '"' },
      symbolData: { symbolID: guid(6) }
    }
  ]
  const copies = (graph: ReturnType<typeof materializeDocument>['graph']) =>
    ['1:11', '1:12'].map((id) => {
      const ids: string[] = []
      const visit = (parentId: string) => {
        for (const child of graph.getChildren(parentId)) {
          ids.push(child.id)
          visit(child.id)
        }
      }
      visit(id)
      return ids
    })
  const whole = copies(materializeDocument(changes).graph)
  // A copy in a nested instance derives its id from that instance's copy, its nearest instance.
  const nested = deriveLayerId(['copy', '1:12', '1:7'])
  expect(whole).toEqual([
    [deriveLayerId(['copy', '1:11', '1:5']), deriveLayerId(['copy', '1:11', '1:3'])],
    [nested, deriveLayerId(['copy', nested, '1:5']), deriveLayerId(['copy', nested, '1:3'])]
  ])
  expect(copies(materializeDocument(changes, [], { pageIds: new Set(['1:10']) }).graph)).toEqual(
    whole
  )
})

test('ids the import mints skip the GUIDs of pages it has not read', () => {
  // The unread page's records sit where the import counts from, in session 0.
  const unread = [
    { sessionID: 0, localID: 1 },
    { sessionID: 0, localID: 2 },
    { sessionID: 0, localID: 3 },
    { sessionID: 0, localID: 4 }
  ]
  const changes: NodeChange[] = [
    { guid: guid(1), type: 'CANVAS', name: 'Design' },
    { guid: guid(2), type: 'SYMBOL', parentIndex: { guid: guid(1), position: '!' } },
    {
      guid: guid(3),
      type: 'TEXT',
      parentIndex: { guid: guid(2), position: '!' },
      textData: { characters: 'Label' }
    },
    {
      guid: guid(4),
      type: 'INSTANCE',
      parentIndex: { guid: guid(1), position: '"' },
      symbolData: { symbolID: guid(2) }
    },
    { guid: unread[0], type: 'CANVAS', name: 'Later' },
    ...unread.slice(1).map((id, index): NodeChange => ({
      guid: id,
      type: 'RECTANGLE',
      parentIndex: { guid: unread[0], position: String.fromCharCode(33 + index) }
    }))
  ]
  const { graph } = materializeDocument(changes, [], { pageIds: new Set(['1:1']) })
  expect(graph.getNode('0:1')?.name).toBe('Later')
  expect(graph.getChildren('1:4')).toHaveLength(1)
  for (const { localID } of unread.slice(1)) expect(graph.getNode(`0:${localID}`)).toBeUndefined()
})

test('a copy whose derived id is a record’s GUID in the file takes the next id derived from the same parts, and the record keeps its GUID', () => {
  const derived = deriveLayerId(['copy', '1:4', '1:3'])
  const [sessionID, localID] = derived.split(':').map(Number)
  const changes: NodeChange[] = [
    { guid: DOCUMENT, type: 'DOCUMENT' },
    {
      guid: guid(1),
      type: 'CANVAS',
      name: 'Design',
      parentIndex: { guid: DOCUMENT, position: '!' }
    },
    { guid: guid(2), type: 'SYMBOL', parentIndex: { guid: guid(1), position: '!' } },
    {
      guid: guid(3),
      type: 'TEXT',
      parentIndex: { guid: guid(2), position: '!' },
      textData: { characters: 'Label' }
    },
    {
      guid: guid(4),
      type: 'INSTANCE',
      parentIndex: { guid: guid(1), position: '"' },
      symbolData: { symbolID: guid(2) }
    },
    // A copy a detach freed keeps the id it derived, and a save keeps it as a record of its own.
    { guid: { sessionID, localID }, type: 'CANVAS', name: 'Later' }
  ]

  const { graph } = materializeDocument(changes, [], { pageIds: new Set(['1:1']) })

  expect(graph.getChildren('1:4').map((copy) => copy.id)).toEqual([
    deriveLayerId(['copy', '1:4', '1:3', '1'])
  ])
  expect(graph.getNode(derived)?.name).toBe('Later')
})

const COPY = deriveLayerId(['copy', '1:4', '1:3'])
const NEXT = deriveLayerId(['copy', '1:4', '1:3', '1'])

/**
 * Design, with component 1:2 holding text 1:3 and instance 1:4 of it, and Later, holding `freed`:
 * a record under the copy's derived id, as a save writes a copy a detach freed. `extra` are more.
 */
function freedOnLater(freed: boolean, extra: NodeChange[] = []): NodeChange[] {
  return [
    { guid: DOCUMENT, type: 'DOCUMENT' },
    {
      guid: guid(1),
      type: 'CANVAS',
      name: 'Design',
      parentIndex: { guid: DOCUMENT, position: '!' }
    },
    { guid: guid(2), type: 'SYMBOL', parentIndex: { guid: guid(1), position: '!' } },
    {
      guid: guid(3),
      type: 'TEXT',
      parentIndex: { guid: guid(2), position: '!' },
      textData: { characters: 'Label' }
    },
    {
      guid: guid(4),
      type: 'INSTANCE',
      parentIndex: { guid: guid(1), position: '"' },
      symbolData: { symbolID: guid(2) }
    },
    {
      guid: guid(9),
      type: 'CANVAS',
      name: 'Later',
      parentIndex: { guid: DOCUMENT, position: '"' }
    },
    ...(freed
      ? [
          {
            guid: guidOf(COPY),
            type: 'RECTANGLE',
            name: 'Freed',
            parentIndex: { guid: guid(9), position: '!' }
          } as NodeChange
        ]
      : []),
    ...extra
  ]
}

test('the page read first, either of the two, names the copy and the record its id holds the same', () => {
  const changes = freedOnLater(true)
  const orders = [
    ['1:1', '1:9'],
    ['1:9', '1:1']
  ]
  for (const [first, then] of orders) {
    const state = materializeDocument(changes, [], { pageIds: new Set([first]) })
    if (first === '1:1')
      expect(state.graph.getChildren('1:4').map((copy) => copy.id)).toEqual([NEXT])
    materializeReader(createDocumentReader(changes, new Set([then])), [], {}, state, {
      edited: false
    })
    expect(state.graph.getChildren('1:4').map((copy) => copy.id)).toEqual([NEXT])
    expect(state.graph.getNode(COPY)?.name).toBe('Freed')
  }
})

test('a copy whose derived id and the next one are both records’ GUIDs takes the one after', () => {
  const second: NodeChange = {
    guid: guidOf(NEXT),
    type: 'RECTANGLE',
    name: 'Second',
    parentIndex: { guid: guid(1), position: '#' }
  }
  const { graph } = materializeDocument(freedOnLater(true, [second]))
  expect(graph.getChildren('1:4').map((copy) => copy.id)).toEqual([
    deriveLayerId(['copy', '1:4', '1:3', '2'])
  ])
  expect(graph.getNode(NEXT)?.name).toBe('Second')
})

test('a copy whose derived id a layer of the window holds, not a record, refuses its page, naming both', () => {
  const changes = freedOnLater(false)
  const state = materializeDocument(changes, [], { pageIds: new Set(['1:9']) })
  state.graph.createNodeWithId(COPY, 'RECTANGLE', '1:9', { name: 'Drawn' })
  const logged = spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    expect(() =>
      materializeReader(createDocumentReader(changes, new Set(['1:1'])), [], {}, state, {
        edited: false
      })
    ).toThrow(LayerIdCollisionError)
    const [message] = logged.mock.calls.at(-1) ?? []
    expect(String(message)).toContain(COPY)
    expect(String(message)).toContain('Drawn')
  } finally {
    logged.mockRestore()
  }
})

// Known gap: the graph doesn't know the GUIDs of pages it hasn't read, so a copy a sync makes again
// takes the id a record there holds, and a load of that page gives the record another.
test.failing(
  'a copy a sync makes again takes the next id while the record holding its own sits on a page not read',
  () => {
    const { graph } = materializeDocument(freedOnLater(true), [], { pageIds: new Set(['1:1']) })
    graph.deleteNode(NEXT)
    graph.syncInstance('1:4')
    expect(graph.getChildren('1:4').map((copy) => copy.id)).toEqual([NEXT])
  }
)

/** The derived id as a record's GUID. */
function guidOf(id: string): GUID {
  const [sessionID, localID] = id.split(':').map(Number)
  return { sessionID, localID }
}

/**
 * A Card whose slot frame 1:4 holds Default, and an instance 1:6 assigning it the content frame
 * `content`, kept on the internal canvas and holding Added; `more` are further records.
 */
function slottedCard(content: GUID, more: NodeChange[] = []): NodeChange[] {
  const slotValue = (target: GUID) => ({
    value: { slotContentIdValue: { guid: target } },
    dataType: 'SLOT_CONTENT_ID',
    resolvedDataType: 'SLOT_CONTENT_ID'
  })
  return [
    { guid: DOCUMENT, type: 'DOCUMENT' },
    { guid: guid(2), type: 'CANVAS', parentIndex: { guid: DOCUMENT, position: '!' } },
    {
      guid: guid(20),
      type: 'CANVAS',
      name: 'Internal Only Canvas',
      internalOnly: true,
      parentIndex: { guid: DOCUMENT, position: '"' }
    },
    {
      guid: guid(3),
      type: 'SYMBOL',
      name: 'Card',
      parentIndex: { guid: guid(2), position: 'a' },
      componentPropDefs: [
        { id: guid(10), name: 'Content', type: 'SLOT', varValue: slotValue(DEFAULT_SLOT_CONTENT) }
      ]
    },
    {
      guid: guid(4),
      type: 'FRAME',
      name: 'Content',
      parentIndex: { guid: guid(3), position: 'a' },
      parameterConsumptionMap: {
        entries: [
          {
            variableField: 'SLOT_CONTENT_ID',
            variableData: {
              value: { propRefValue: { defId: guid(10) } },
              dataType: 'PROP_REF',
              resolvedDataType: 'SLOT_CONTENT_ID'
            }
          }
        ]
      }
    },
    {
      guid: guid(5),
      type: 'TEXT',
      name: 'Default',
      parentIndex: { guid: guid(4), position: 'a' },
      textData: { characters: 'Default' }
    },
    {
      guid: guid(6),
      type: 'INSTANCE',
      name: 'Card',
      parentIndex: { guid: guid(2), position: 'b' },
      symbolData: { symbolID: guid(3) },
      componentPropAssignments: [{ defID: guid(10), varValue: slotValue(content) }]
    },
    {
      guid: content,
      type: 'FRAME',
      name: 'Content',
      isSlotContent: true,
      parentIndex: { guid: guid(20), position: 'a' }
    },
    {
      guid: guid(7),
      type: 'TEXT',
      name: 'Added',
      parentIndex: { guid: content, position: 'a' },
      textData: { characters: 'Added' }
    },
    ...more
  ] as NodeChange[]
}

test('a slot frame whose content frame holds the id it derives, as a save writes it, is that layer', () => {
  const slot = deriveLayerId(['copy', '1:6', '1:4'])
  const { graph } = materializeDocument(slottedCard(guidOf(slot)))
  expect(graph.getNode(slot)?.parentId).toBe('1:6')
  expect(graph.getChildren(slot).map((layer) => layer.name)).toEqual(['Added'])
})

test('a slot frame whose derived id another record holds takes the next one, and the record keeps its GUID', () => {
  const slot = deriveLayerId(['copy', '1:6', '1:4'])
  const other: NodeChange = {
    guid: guidOf(slot),
    type: 'RECTANGLE',
    name: 'Other',
    parentIndex: { guid: guid(2), position: 'c' }
  }

  const { graph } = materializeDocument(slottedCard(guid(99), [other]))

  expect(graph.getNode(deriveLayerId(['copy', '1:6', '1:4', '1']))?.parentId).toBe('1:6')
  expect(graph.getNode(slot)).toMatchObject({ name: 'Other', parentId: '1:2' })
})

test('a slot frame saved under the next id, beside the record holding the one it derives, is that layer again', () => {
  const slot = deriveLayerId(['copy', '1:6', '1:4'])
  const next = deriveLayerId(['copy', '1:6', '1:4', '1'])
  const other: NodeChange = {
    guid: guidOf(slot),
    type: 'RECTANGLE',
    name: 'Other',
    parentIndex: { guid: guid(2), position: 'c' }
  }

  const { graph } = materializeDocument(slottedCard(guidOf(next), [other]))

  expect(graph.getNode(next)?.parentId).toBe('1:6')
  expect(graph.getChildren(next).map((layer) => layer.name)).toEqual(['Added'])
  expect(graph.getNode(slot)).toMatchObject({ name: 'Other', parentId: '1:2' })
})
