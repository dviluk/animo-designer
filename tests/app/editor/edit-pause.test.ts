import { afterEach, beforeEach, expect, test } from 'bun:test'

import { resolveEditorProfile } from '@open-pencil/core'
import { SceneGraph } from '@open-pencil/scene-graph'

import {
  areEditsPaused,
  pauseEdits,
  saveWhenEditable,
  untilEditsResume
} from '@/app/editor/edit-pause'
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

/** Makes everything that hears a pause begin or end fail, until the returned function is called. */
const failListeners = () =>
  store.onEditorEvent('document:restrictions-changed', () => {
    throw new Error('A listener failed')
  })

test('a pause that fails to begin leaves the document open for editing', () => {
  const mend = failListeners()
  expect(() => pauseEdits(store)).toThrow('A listener failed')
  mend()
  expect([areEditsPaused(store), resolveEditorProfile(store.state).editsPaused]).toEqual([
    false,
    false
  ])
  store.renamePage(store.state.currentPageId, 'Mine')
  expect(pageName()).toBe('Mine')
})

test('a listener that fails as a pause ends leaves nothing waiting', async () => {
  const resume = pauseEdits(store)
  const waiting = untilEditsResume(store)
  failListeners()
  expect(resume).toThrow('A listener failed')
  await waiting
  expect(areEditsPaused(store)).toBe(false)
})
