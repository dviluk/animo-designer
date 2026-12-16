import { expect, test } from 'bun:test'

import { interpretInstance } from '#fig/instance-overrides/interpret'
import type { ComponentPropAssignment, SymbolOverride } from '#fig/instance-overrides/types'

import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { guid } from '@open-pencil/test-support/fig/guid'

const SHOWN = guid(90)
const TEXT = guid(91)
const CARD = guid(1)
const MARK = guid(3)
const LABEL = guid(4)
const ROW = guid(20)
const NESTED_CARD = guid(21)
const PLACED_ROW = guid(30)

interface Contributions {
  rowAssigns?: boolean
  rowClaims?: boolean
  nestedAssigns?: boolean
  nestedClaims?: boolean
}

function shownAssignment(value: boolean): ComponentPropAssignment[] {
  return [{ defID: SHOWN, value: { boolValue: value } }]
}

function rowOverrides({ rowAssigns, rowClaims }: Contributions): SymbolOverride[] {
  const overrides: SymbolOverride[] = []
  if (rowAssigns !== undefined) {
    overrides.push({
      guidPath: { guids: [NESTED_CARD] },
      componentPropAssignments: shownAssignment(rowAssigns)
    })
  }
  if (rowClaims !== undefined) {
    overrides.push({ guidPath: { guids: [NESTED_CARD, MARK] }, visible: rowClaims })
  }
  return overrides
}

function nestedCard({ nestedAssigns, nestedClaims }: Contributions): NodeChange {
  const overrides: SymbolOverride[] =
    nestedClaims === undefined ? [] : [{ guidPath: { guids: [MARK] }, visible: nestedClaims }]
  return {
    guid: NESTED_CARD,
    type: 'INSTANCE',
    parentIndex: { guid: ROW, position: '!' },
    symbolData: { symbolID: CARD, symbolOverrides: overrides },
    ...(nestedAssigns === undefined
      ? {}
      : { componentPropAssignments: shownAssignment(nestedAssigns) })
  } as NodeChange
}

function markVisibility(contributions: Contributions): boolean | undefined {
  const changes = [
    {
      guid: CARD,
      type: 'SYMBOL',
      componentPropDefs: [
        { id: SHOWN, name: 'Shown', type: 'BOOL', initialValue: { boolValue: true } }
      ]
    },
    { guid: guid(2), type: 'FRAME', parentIndex: { guid: CARD, position: '!' } },
    {
      guid: MARK,
      type: 'RECTANGLE',
      parentIndex: { guid: guid(2), position: '!' },
      componentPropRefs: [{ defID: SHOWN, componentPropNodeField: 'VISIBLE' }]
    },
    { guid: ROW, type: 'SYMBOL' },
    nestedCard(contributions),
    {
      guid: PLACED_ROW,
      type: 'INSTANCE',
      symbolData: { symbolID: ROW, symbolOverrides: rowOverrides(contributions) }
    }
  ] as NodeChange[]
  const [card] = interpretInstance(changes, '1:30').children
  return card.children[0].children[0].properties.visible
}

const textCard = {
  guid: CARD,
  type: 'SYMBOL',
  componentPropDefs: [
    { id: TEXT, name: 'Text', type: 'TEXT', initialValue: { textValue: 'Default' } }
  ]
}
const boundLabel = {
  guid: LABEL,
  type: 'TEXT',
  parentIndex: { guid: CARD, position: '!' },
  textData: { characters: 'Default' },
  componentPropRefs: [{ defID: TEXT, componentPropNodeField: 'TEXT_DATA' }]
}

function labelText(overrides: SymbolOverride[], assigned = 'Assigned'): string | undefined {
  const changes = [
    textCard,
    boundLabel,
    {
      guid: PLACED_ROW,
      type: 'INSTANCE',
      symbolData: { symbolID: CARD, symbolOverrides: overrides },
      componentPropAssignments: [{ defID: TEXT, value: { textValue: assigned } }]
    }
  ] as NodeChange[]
  return interpretInstance(changes, '1:30').children[0].properties.textData?.characters
}

/** The label of a card placed in a row, read through an instance of the row. */
function nestedLabelText(rowOverrides: SymbolOverride[]): string | undefined {
  const changes = [
    textCard,
    boundLabel,
    { guid: ROW, type: 'SYMBOL' },
    {
      guid: NESTED_CARD,
      type: 'INSTANCE',
      parentIndex: { guid: ROW, position: '!' },
      symbolData: {
        symbolID: CARD,
        symbolOverrides: [{ guidPath: { guids: [LABEL] }, textData: { characters: 'Claimed' } }]
      }
    },
    {
      guid: PLACED_ROW,
      type: 'INSTANCE',
      symbolData: { symbolID: ROW, symbolOverrides: rowOverrides }
    }
  ] as NodeChange[]
  return interpretInstance(changes, '1:30').children[0].children[0].properties.textData?.characters
}

// The fork keeps an owner's own text over its own text assignment (ANIMO.md, the thirteenth change):
// upstream takes the assignment, which turned labels the owner's designs set into the default.
test("keeps an instance's own text claim over its own text assignment", () => {
  expect(labelText([{ guidPath: { guids: [LABEL] }, textData: { characters: 'Claimed' } }])).toBe(
    'Claimed'
  )
})

test.each([
  ['a button whose label property keeps its first value', 'Report a problem', 'Edit'],
  ["a status bar whose time property keeps the component's time", '9:12', '12:50']
])("keeps the text of %s, as the owner's designs hold it", (_, assigned, text) => {
  expect(
    labelText([{ guidPath: { guids: [LABEL] }, textData: { characters: text } }], assigned)
  ).toBe(text)
})

test("takes an outer owner's text assignment over a nested record's own text", () => {
  expect(
    nestedLabelText([
      {
        guidPath: { guids: [NESTED_CARD] },
        componentPropAssignments: [{ defID: TEXT, value: { textValue: 'Assigned' } }]
      }
    ])
  ).toBe('Assigned')
})

test.each([
  [
    'shows a layer its owner assigns shown though the same owner hides it',
    { rowAssigns: true, rowClaims: false },
    true
  ],
  [
    'hides a layer its owner assigns hidden though the same owner shows it',
    { rowAssigns: false, rowClaims: true },
    false
  ],
  ['keeps a hidden claim when no owner assigns the property', { rowClaims: false }, false],
  ['hides a layer an assignment hides without a claim', { rowAssigns: false }, false],
  [
    'takes a nested record assignment over the same record claim',
    { nestedAssigns: true, nestedClaims: false },
    true
  ],
  [
    'takes an outer claim over the nested record assignment',
    { nestedAssigns: true, rowClaims: false },
    false
  ],
  [
    'takes an outer assignment over the nested record claim',
    { rowAssigns: true, nestedClaims: false },
    true
  ]
] satisfies [string, Contributions, boolean][])('%s', (_, contributions, visible) => {
  expect(markVisibility(contributions)).toBe(visible)
})
