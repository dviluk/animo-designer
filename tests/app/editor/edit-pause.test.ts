import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'

import { areEditsPaused, pauseEdits, saveWhenEditable } from '@/app/editor/edit-pause'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

import { settle } from '#tests/helpers/async'

let store: EditorStore

beforeEach(() => {
  store = createEditorStore(new SceneGraph())
})

afterEach(() => store.dispose())

/** Saves a page's name as a field does when it is left. */
const leaveField = () =>
  saveWhenEditable(store, () => store.renamePage(store.state.currentPageId, 'Typed'))
const pageName = () => store.graph.getPages()[0].name

test('what was typed as a pause began is saved once edits resume', async () => {
  const before = pageName()
  const resume = pauseEdits(store)
  leaveField()
  await settle()
  expect(pageName()).toBe(before)

  resume()
  await settle()
  expect(pageName()).toBe('Typed')
})

test('what was typed for a document that was replaced meanwhile goes with it', async () => {
  const resume = pauseEdits(store)
  leaveField()
  store.replaceGraph(new SceneGraph())
  const before = pageName()
  resume()
  await settle()
  expect(pageName()).toBe(before)
})

test('a pause that fails to begin leaves the document open for editing', () => {
  const failing = spyOn(store, 'setEditsPaused').mockImplementationOnce(() => {
    throw new Error('A listener failed')
  })
  expect(() => pauseEdits(store)).toThrow('A listener failed')
  failing.mockRestore()
  expect(areEditsPaused(store)).toBe(false)
  pauseEdits(store)()
  expect(areEditsPaused(store)).toBe(false)
})
