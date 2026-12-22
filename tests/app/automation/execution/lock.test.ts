import { afterEach, beforeEach, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'

import { acquireDocumentEdit } from '@/app/automation/execution/lock'
import { pauseEdits } from '@/app/editor/edit-pause'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

let store: EditorStore

beforeEach(() => {
  store = createEditorStore(new SceneGraph())
})

afterEach(() => store.dispose())

test('agents’ edits wait for a pause to end, then take turns in the order they came', async () => {
  const resume = pauseEdits(store)
  const turns: string[] = []
  const edits = ['first', 'second'].map(async (name) => {
    const release = await acquireDocumentEdit(store)
    turns.push(name)
    release()
  })
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  expect(turns).toEqual([])
  resume()
  await Promise.all(edits)
  expect(turns).toEqual(['first', 'second'])
})

test('an edit cancelled during a pause stops waiting and leaves the next one its turn', async () => {
  const resume = pauseEdits(store)
  const cancel = new AbortController()
  const cancelled = acquireDocumentEdit(store, cancel.signal)
  const next = acquireDocumentEdit(store)
  cancel.abort()
  await expect(cancelled).rejects.toThrow()
  resume()
  const release = await next
  release()
})
