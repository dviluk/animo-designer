import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import * as Y from 'yjs'

import { encodeUnit, readUnitFormat, UNIT_FORMAT, type EncodedUnit } from '@open-pencil/collab'
import { buildFigUnit } from '@open-pencil/core/io/formats/fig'
import { createFigDocumentSession, DOCUMENT_UNIT } from '@open-pencil/fig'
import type { SceneGraph } from '@open-pencil/scene-graph'
import { readFixtureArrayBuffer } from '@open-pencil/test-support/paths'

import { parseFigFileViaWorker } from '#core/io/formats/fig/read'
import { releaseFigPopulationWorker } from '#core/kiwi/fig/population/client'

/**
 * The sha256 of each unit of tests/fixtures/slots.fig as a tab writes it into a room. A change
 * that moves one fails here: keep the bytes, or move UNIT_FORMAT and pin them again, since rooms
 * keep the units their tabs wrote and a tab on another build must not write the same unit as
 * other bytes.
 */
const PINNED: Record<string, string> = {
  'component:13:5': '5a816b0e10d36dc62f26297a0b4c8b7954ff602a490d0708b3c98ad39172b34c',
  'component:13:8': 'f3d1ca8872a935cd25647346462dcbf9b16fd60657e4f0d4c41599cb8da24067',
  'component:14:15': 'e1a4dc87824c8cf7bc3d59911a7207f6dc83dd5725f44c533712f88d486e3127',
  'component:14:18': '47e0b1178e20ff885e03384969cc10bd52e551e1cfbce17d3de464c1f0f93060',
  'component:14:23': 'f73840f67b9c230165ec428451d4f3c2cc63b97e81c419ffce6c38bfe5fd3eb5',
  'component:14:25': '767b407f631a1169f86293b874d24cd915e0866fb88117940370f4d41a54f468',
  'component:14:28': 'ab37da23a6a234b254234ded66b6158d989b7b9ff7a0be18dc24006350843d9c',
  'component:14:31': 'c9fe8a763c34c22be096b4831c5de98ff9dd72715d133f336ac0f198000bcdcf',
  document: '4faa1216111445e47f8649492cd98c1586086779770ce4077b5ac1a72689af17',
  'holder:14:34': '1293d03bfd3d14e788c7de3b488a3e0c163d274e34d84b2871cc77db19a71121',
  'page:0:1': '64a2e3f502ceeaf33c5cb10069aa490c83a302aac6be0546cfb499f6512cb13c',
  'page:13:14': '0327121ef08855de14bfe05a617d92794b3847f5a98d3bb9331431f04f678da1'
}

async function withSlots<T>(run: (graph: SceneGraph, keys: string[]) => Promise<T>): Promise<T> {
  const bytes = readFixtureArrayBuffer('slots.fig')
  const graph = await parseFigFileViaWorker(bytes.slice(0), { populate: 'first-page' })
  try {
    const keys = [...createFigDocumentSession(bytes.slice(0)).units().parents.keys()]
    return await run(graph, keys)
  } finally {
    releaseFigPopulationWorker(graph)
  }
}

const sha256 = (unit: EncodedUnit) => createHash('sha256').update(unit.update).digest('hex')

test('the document unit of slots.fig records the unit format, and the room reads it back', async () => {
  const unit = await withSlots(async (graph) =>
    encodeUnit(await buildFigUnit(graph, DOCUMENT_UNIT))
  )
  const room = new Y.Doc()
  Y.applyUpdateV2(room, unit.update)
  expect(readUnitFormat(room.getMap('meta'))).toBe(UNIT_FORMAT)
})

test('every unit of slots.fig encodes to its pinned sum', async () => {
  const sums = await withSlots(async (graph, keys) => {
    const found: Record<string, string> = {}
    for (const key of keys) found[key] = sha256(encodeUnit(await buildFigUnit(graph, key)))
    return found
  })
  expect(sums).toEqual(PINNED)
})
