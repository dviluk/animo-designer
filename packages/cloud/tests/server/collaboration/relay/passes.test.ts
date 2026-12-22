import { describe, expect, test } from 'bun:test'

import { UnknownContentError } from '#cloud/server/collaboration/relay/packed'
import {
  guardedPasses,
  NOTHING_HELD,
  packedPasses,
  yjsPasses,
  type RoomPasses
} from '#cloud/server/collaboration/relay/passes'
import * as Y from 'yjs'

/** Every type of value a room can hold, by lib0's type bytes, and nested ones. */
const VALUES = [
  undefined,
  null,
  0,
  -1,
  63,
  64,
  -8_192,
  2 ** 31 - 1,
  -(2 ** 31),
  0.5,
  0.1,
  2 ** 40,
  2n ** 60n,
  true,
  false,
  '',
  'Bodega fría 🧊',
  'x'.repeat(300),
  new Uint8Array([0, 127, 128, 255]),
  new Uint8Array(300).fill(200),
  [],
  {},
  { name: 'Card', fills: [{ color: { r: 0.1, g: 1, b: 0 }, visible: true }], size: [1, [2, []]] }
]

/** Puts an item of Yjs's older JSON content in a document, which no shared type writes any more. */
function insertJSON(document: Y.Doc, values: unknown[]) {
  document.transact((transaction) => {
    const id = Y.createID(document.clientID, Y.getState(document.store, document.clientID))
    const list = document.getArray('json')
    new Y.Item(id, null, null, null, null, list, null, new Y.ContentJSON(values)).integrate(
      transaction,
      0
    )
  })
}

const CONTENT: Record<string, (document: Y.Doc) => void> = {
  values: (document) => {
    // A list refuses some of these on their own, and holds them all inside an object.
    document.getArray('values').insert(
      0,
      VALUES.map((value) => ({ value }))
    )
    for (const [index, value] of VALUES.entries()) document.getMap('map').set(`${index}`, value)
  },
  bytes: (document) => document.getArray('bytes').insert(0, [new Uint8Array([1, 200, 3])]),
  text: (document) => {
    const text = document.getText('text')
    text.insert(0, 'Bodega fría 🧊')
    text.format(0, 6, { bold: true, link: { href: 'a' } })
    text.insertEmbed(3, { image: 'one' })
  },
  'nested types': (document) => {
    const layer = new Y.Map<unknown>()
    document.getMap('nodes').set('1:2', layer)
    layer.set('children', Y.Array.from(['1:3', '1:4']))
    layer.set('xml', new Y.XmlElement('p'))
  },
  'older JSON': (document) => insertJSON(document, [{ a: [1, 'two'] }, undefined, null]),
  deletions: (document) => {
    const map = document.getMap('map')
    for (let turn = 0; turn < 4; turn++) map.set('x', { turn })
    const layer = new Y.Map<unknown>()
    map.set('gone', layer)
    layer.set('inside', [1, 2])
    map.delete('gone')
    document.getArray('list').insert(0, [1, 2, 3, 4])
    document.getArray('list').delete(1, 2)
  }
}

/** A document's V2 updates, one for each change. */
function updatesOf(...changes: ((document: Y.Doc) => void)[]) {
  const document = new Y.Doc()
  const updates: Uint8Array[] = []
  document.on('updateV2', (update: Uint8Array) => updates.push(update))
  for (const change of changes) document.transact(() => change(document))
  return { document, updates }
}

const saved = (update: Uint8Array) => Y.convertUpdateFormatV2ToV1(update)

/** Holds every pass over `updates`, and over them as one room, to the bytes Yjs writes. */
function expectYjsBytes(updates: Uint8Array[], stateVectors: Uint8Array[]) {
  const room = Y.mergeUpdatesV2(updates)
  expect(packedPasses.load([saved(room)])).toEqual(yjsPasses.load([saved(room)]))
  expect(packedPasses.load(updates.map(saved))).toEqual(yjsPasses.load(updates.map(saved)))
  expect(packedPasses.merge(updates)).toEqual(yjsPasses.merge(updates))
  expect(packedPasses.save(room)).toEqual(yjsPasses.save(room))
  expect(packedPasses.stateVector(room)).toEqual(yjsPasses.stateVector(room))
  for (const vector of stateVectors) {
    expect(packedPasses.missing(room, vector)).toEqual(yjsPasses.missing(room, vector))
  }
}

describe('passes over a room with its values packed', () => {
  for (const [name, change] of Object.entries(CONTENT)) {
    test(`write the bytes Yjs writes for ${name}`, () => {
      const { document, updates } = updatesOf(change, (later) => later.getMap('m').set('y', [1]))
      const [first] = updates
      if (!first) throw new Error('Expected an update')
      expectYjsBytes(updates, [
        NOTHING_HELD,
        Y.encodeStateVectorFromUpdateV2(first),
        Y.encodeStateVector(document),
        // A peer that holds the first half of an item's values lacks the rest of them.
        Y.encodeStateVector(new Map([[document.clientID, 2]]))
      ])
    })
  }

  test('write the bytes Yjs writes for a room with a gap and two writers', () => {
    const typed = (value: string) => (document: Y.Doc) =>
      document.getArray('list').push([{ value }])
    const alice = updatesOf(typed('a'), typed('b'), typed('c'))
    const bob = updatesOf(typed('d'), typed('e'))
    // Alice's second edit never arrived.
    const held = [...alice.updates.filter((_, index) => index !== 1), ...bob.updates]
    expectYjsBytes(held, [
      Y.encodeStateVector(bob.document),
      Y.encodeStateVector(new Map([[alice.document.clientID, 1]]))
    ])
  })

  test('write the bytes Yjs writes for a map value that overlapping updates cut in two', () => {
    const document = new Y.Doc()
    const setTurns = (from: number, to: number) => {
      for (let turn = from; turn < to; turn++) document.getMap('map').set('x', turn)
      return Y.encodeStateAsUpdateV2(document)
    }
    // Values set over are collected into one run of deletions, which the second update holds whole.
    expectYjsBytes([setTurns(0, 2), setTurns(2, 6)], [NOTHING_HELD])
  })
})

describe('guarded passes', () => {
  const { document, updates } = updatesOf(
    (doc) => doc.getMap('m').set('x', { a: 1 }),
    (doc) => doc.getMap('m').set('y', 'two')
  )
  const room = Y.mergeUpdatesV2(updates)
  const refuse = () => {
    throw new Error('Not this one')
  }
  const refusing: RoomPasses = {
    load: refuse,
    merge: refuse,
    stateVector: refuse,
    missing: refuse,
    save: refuse
  }
  const each: Record<keyof RoomPasses, (passes: RoomPasses) => Uint8Array> = {
    load: (passes) => passes.load(updates.map(saved)),
    merge: (passes) => passes.merge(updates),
    stateVector: (passes) => passes.stateVector(room),
    missing: (passes) => passes.missing(room, NOTHING_HELD),
    save: (passes) => passes.save(room)
  }

  for (const [name, pass] of Object.entries(each)) {
    test(`leave ${name} to Yjs when the fast one throws`, () => {
      const reasons: unknown[] = []
      const passes = guardedPasses((error) => reasons.push(error), refusing)
      expect(pass(passes)).toEqual(pass(yjsPasses))
      // The room stays with Yjs from here on, which is said once.
      expect(pass(passes)).toEqual(pass(yjsPasses))
      expect(reasons).toEqual([new Error('Not this one')])
    })
  }

  test('leave a room holding a subdocument to Yjs, which keeps its options', () => {
    const holding = updatesOf((doc) =>
      doc.getMap('m').set('sub', new Y.Doc({ guid: 'sub', meta: { kept: true }, autoLoad: true }))
    )
    const update = saved(Y.encodeStateAsUpdateV2(holding.document))
    expect(() => packedPasses.load([update])).toThrow(UnknownContentError)
    const reasons: unknown[] = []
    const loaded = guardedPasses((error) => reasons.push(error)).load([update])
    expect(reasons).toEqual([expect.any(UnknownContentError)])
    const reopened = new Y.Doc()
    Y.applyUpdateV2(reopened, loaded)
    expect(reopened.getMap<Y.Doc>('m').get('sub')?.meta).toEqual({ kept: true })
  })

  test('throw what Yjs throws on an update it cannot read either', () => {
    const reasons: unknown[] = []
    const passes = guardedPasses((error) => reasons.push(error))
    const cut = saved(Y.encodeStateAsUpdateV2(document)).subarray(0, -4)
    expect(() => passes.load([cut])).toThrow()
    expect(reasons).toEqual([])
  })
})
