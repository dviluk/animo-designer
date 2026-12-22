import { afterEach, beforeEach, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

import { beginHoldingEdits, dropHeldEdits, holdEditsForRoom } from '@/app/collab/held-edits'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

let store: EditorStore

beforeEach(() => {
  store = createEditorStore(new SceneGraph())
})

afterEach(() => store.dispose())

const draw = (name: string) =>
  store.graph.createNode('FRAME', expectDefined(store.graph.getPages()[0]).id, { name }).id

test('a room takes over what was recorded since before its ticket was asked for', () => {
  beginHoldingEdits(store)
  const first = draw('First')
  // A second try to join goes on with the recording that runs.
  beginHoldingEdits(store)
  const stop = holdEditsForRoom(store)
  const second = draw('Second')
  expect(stop()?.created).toEqual(new Set([first, second]))
})

test('a document that takes the place of another starts a recording of its own', () => {
  beginHoldingEdits(store)
  draw('Before')
  store.replaceGraph(new SceneGraph())
  const stop = holdEditsForRoom(store)
  const after = draw('After')
  expect(stop()?.created).toEqual(new Set([after]))
})

test('a recording dropped because no room comes is not handed to a later one', () => {
  beginHoldingEdits(store)
  draw('Alone')
  dropHeldEdits(store)
  expect(holdEditsForRoom(store)()?.created ?? new Set()).toEqual(new Set())
})

test('a room left before it answered leaves the recording to the next one', () => {
  holdEditsForRoom(store)
  const first = draw('First')
  const next = holdEditsForRoom(store)
  const second = draw('Second')
  expect(next()?.created).toEqual(new Set([first, second]))
  // Once a room has answered, the next starts anew.
  expect(holdEditsForRoom(store)()).toBeNull()
})
