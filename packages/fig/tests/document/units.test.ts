import { expect, test } from 'bun:test'

import { figArchiveOf } from '#fig-tests/helpers/fig-fixtures'
import { createArchiveDocumentReader } from '#fig/document/read'
import { DOCUMENT_UNIT, fileUnits } from '#fig/document/units'

import { materializeFigArchive } from '@open-pencil/fig'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { guid } from '@open-pencil/test-support/fig/guid'

const at = (parent: number, position: string) => ({ guid: guid(parent), position })

/**
 * Parts holds Card, with a nested Badge, in a Shelf frame beside a Label, and an Icon set of two
 * variants; Screens holds a Screen frame of instances and a Tag two holders deep; the internal
 * canvas holds a fill style and a slot's content frame with a text in it.
 */
const records: NodeChange[] = [
  { guid: guid(0), type: 'DOCUMENT', name: 'Document' },
  { guid: guid(1), type: 'CANVAS', name: 'Parts', parentIndex: at(0, '!') },
  { guid: guid(2), type: 'FRAME', name: 'Shelf', parentIndex: at(1, '!') },
  { guid: guid(3), type: 'SYMBOL', name: 'Card', parentIndex: at(2, '!') },
  { guid: guid(4), type: 'RECTANGLE', name: 'Back', parentIndex: at(3, '!') },
  { guid: guid(5), type: 'SYMBOL', name: 'Badge', parentIndex: at(3, '"') },
  { guid: guid(6), type: 'ELLIPSE', name: 'Mark', parentIndex: at(5, '!') },
  {
    guid: guid(7),
    type: 'INSTANCE',
    name: 'Badge in Card',
    parentIndex: at(3, '#'),
    symbolData: { symbolID: guid(5) }
  },
  { guid: guid(8), type: 'TEXT', name: 'Label', parentIndex: at(2, '"') },
  { guid: guid(9), type: 'FRAME', name: 'Icon', isStateGroup: true, parentIndex: at(1, '"') },
  { guid: guid(10), type: 'SYMBOL', name: 'Kind=Star', parentIndex: at(9, '!') },
  { guid: guid(11), type: 'RECTANGLE', name: 'Point', parentIndex: at(10, '!') },
  { guid: guid(12), type: 'SYMBOL', name: 'Kind=Heart', parentIndex: at(9, '"') },
  { guid: guid(13), type: 'CANVAS', name: 'Screens', parentIndex: at(0, '"') },
  { guid: guid(14), type: 'FRAME', name: 'Screen', parentIndex: at(13, '!') },
  {
    guid: guid(15),
    type: 'INSTANCE',
    name: 'Card on Screen',
    parentIndex: at(14, '!'),
    symbolData: { symbolID: guid(3) }
  },
  {
    guid: guid(16),
    type: 'INSTANCE',
    name: 'Star on Screen',
    parentIndex: at(14, '"'),
    symbolData: { symbolID: guid(10) }
  },
  { guid: guid(17), type: 'FRAME', name: 'Wrapper', parentIndex: at(13, '"') },
  { guid: guid(18), type: 'FRAME', name: 'Inner', parentIndex: at(17, '!') },
  { guid: guid(19), type: 'SYMBOL', name: 'Tag', parentIndex: at(18, '!') },
  { guid: guid(20), type: 'TEXT', name: 'Caption', parentIndex: at(17, '"') },
  { guid: guid(21), type: 'CANVAS', name: 'Internal', internalOnly: true, parentIndex: at(0, '#') },
  {
    guid: guid(22),
    type: 'RECTANGLE',
    name: 'Brand/Fill',
    styleType: 'FILL',
    parentIndex: at(21, '!')
  },
  {
    guid: guid(23),
    type: 'FRAME',
    name: 'Slot content',
    isSlotContent: true,
    parentIndex: at(21, '"')
  },
  { guid: guid(24), type: 'TEXT', name: 'Slot text', parentIndex: at(23, '!') }
]

/** A slot's content frame and its layers, which a window shows only as copies in a slot. */
const SLOT_CONTENT = new Set(['Slot content', 'Slot text'])

test('every stored layer is in exactly one unit, copies and slot content in none, and every chain ends at the document', async () => {
  const bytes = await figArchiveOf(records)
  const { reader } = createArchiveDocumentReader(bytes)
  const { units, parents } = fileUnits(reader)
  const names = new Map(records.map((record) => [`1:${record.guid?.localID}`, record.name]))
  const placed = Object.fromEntries([...units].map(([id, unit]) => [names.get(id) ?? id, unit]))
  expect(placed).toEqual({
    Document: DOCUMENT_UNIT,
    Parts: DOCUMENT_UNIT,
    Screens: DOCUMENT_UNIT,
    Internal: DOCUMENT_UNIT,
    'Brand/Fill': DOCUMENT_UNIT,
    Shelf: 'holder:1:2',
    Card: 'component:1:3',
    Back: 'component:1:3',
    Badge: 'component:1:5',
    Mark: 'component:1:5',
    'Badge in Card': 'component:1:3',
    Label: 'page:1:1',
    Icon: 'holder:1:9',
    'Kind=Star': 'component:1:10',
    Point: 'component:1:10',
    'Kind=Heart': 'component:1:12',
    Screen: 'page:1:13',
    'Card on Screen': 'page:1:13',
    'Star on Screen': 'page:1:13',
    Wrapper: 'holder:1:17',
    Inner: 'holder:1:18',
    Tag: 'component:1:19',
    Caption: 'page:1:13'
  })
  expect(new Set(units.keys())).toEqual(
    new Set(
      records
        .filter((record) => !SLOT_CONTENT.has(record.name ?? ''))
        .map((record) => `1:${record.guid?.localID}`)
    )
  )

  expect(Object.fromEntries([...parents].map(([unit, from]) => [unit, [...from].sort()]))).toEqual({
    [DOCUMENT_UNIT]: [],
    'holder:1:2': [DOCUMENT_UNIT],
    'component:1:3': ['holder:1:2'],
    'component:1:5': ['component:1:3'],
    'page:1:1': ['holder:1:2'],
    'holder:1:9': [DOCUMENT_UNIT],
    'component:1:10': ['holder:1:9'],
    'component:1:12': ['holder:1:9'],
    'page:1:13': [DOCUMENT_UNIT, 'holder:1:17'],
    'holder:1:17': [DOCUMENT_UNIT],
    'holder:1:18': ['holder:1:17'],
    'component:1:19': ['holder:1:18']
  })
  const chainEnds = (unit: string, seen: ReadonlySet<string> = new Set()): boolean => {
    if (unit === DOCUMENT_UNIT) return true
    const from = parents.get(unit)
    if (!from || from.size === 0 || seen.has(unit)) return false
    return [...from].every((parent) => chainEnds(parent, new Set([...seen, unit])))
  }
  expect([...parents.keys()].filter((unit) => !chainEnds(unit))).toEqual([])

  // The copies a load builds inside instances, where a file keeps no record, are in no unit.
  const { graph } = materializeFigArchive(bytes)
  const insideInstance = (id: string): boolean => {
    for (let at = graph.getNode(id)?.parentId; at; at = graph.getNode(at)?.parentId)
      if (graph.getNode(at)?.type === 'INSTANCE') return true
    return false
  }
  const copies = [...graph.getAllNodes()].filter((node) => insideInstance(node.id))
  expect(copies.length).toBeGreaterThan(0)
  expect(copies.filter((copy) => units.has(copy.id))).toEqual([])
})
