import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'

import {
  commitDOMCodeSession,
  createDOMCodeSession,
  previewDOMCode,
  resetDOMCodePreview,
  type DOMCodeSession
} from '@/app/code/dom-preview'
import { pauseEdits } from '@/app/editor/edit-pause'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

import { stubHTMLImporter } from '#tests/helpers/code-preview'

let store: EditorStore

beforeEach(() => {
  stubHTMLImporter()
  store = createEditorStore(new SceneGraph())
})

afterEach(() => store.dispose())

const pageName = () => store.graph.getPages()[0].name
/** An edit with an undo step of its own. */
const renamePage = (name: string) => store.updateNodeWithUndo(store.state.currentPageId, { name })
const undoSteps = () => store.undo.stacks.undo.length

async function preview(session: DOMCodeSession) {
  expect(await previewDOMCode(store, session, '<p>Written</p>', 'css')).toEqual({ ok: true })
  expect(pageName()).toBe('Code preview')
}

test('a pause of the edits shows the document again, with its history', async () => {
  renamePage('Drawn')
  const { graph } = store
  const session = createDOMCodeSession(store)
  await preview(session)

  const resume = pauseEdits(store)
  expect(store.graph).toBe(graph)
  expect(undoSteps()).toBe(1)
  resume()
  commitDOMCodeSession(store, session)
  expect(pageName()).toBe('Drawn')
})

test('a preview after a pause starts from what was drawn since', async () => {
  const session = createDOMCodeSession(store)
  await preview(session)
  pauseEdits(store)()
  renamePage('Drawn since')

  await preview(session)
  resetDOMCodePreview(store, session)
  expect(pageName()).toBe('Drawn since')
  expect(undoSteps()).toBe(1)
})

describe('a preview that is ready during a pause', () => {
  /** Has a preview laid out while edits are paused, then `change` the document and resume. */
  async function laidOutWhile(change: () => void) {
    const session = createDOMCodeSession(store)
    const { graph } = store
    const resume = pauseEdits(store)
    const previewed = previewDOMCode(store, session, '<p>Written</p>', 'css')
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    expect(store.graph).toBe(graph)
    change()
    resume()
    return { session, graph, result: await previewed }
  }

  test('shows once edits resume', async () => {
    const { session, graph, result } = await laidOutWhile(() => undefined)
    expect(result).toEqual({ ok: true })
    expect(pageName()).toBe('Code preview')
    resetDOMCodePreview(store, session)
    expect(store.graph).toBe(graph)
  })

  test('covers no version that took the place of the one it was typed for', async () => {
    const restored = new SceneGraph()
    const { session, result } = await laidOutWhile(() => store.replaceGraph(restored))
    expect(result.ok).toBe(false)
    expect(store.graph).toBe(restored)
    await preview(session)
    resetDOMCodePreview(store, session)
    expect(store.graph).toBe(restored)
  })

  test('stays away from a document that takes no edits any more', async () => {
    const { graph, result } = await laidOutWhile(() => store.setReadOnly(true))
    expect(result.ok).toBe(false)
    expect(store.graph).toBe(graph)
  })
})

describe('once another document took the place of the preview', () => {
  /** Puts a restored version in the place of whatever the editor shows, with an edit made to it. */
  function restore(): SceneGraph {
    const restored = new SceneGraph()
    store.replaceGraph(restored)
    renamePage('Restored')
    return restored
  }

  test.each([
    ['closing', resetDOMCodePreview],
    ['keeping', commitDOMCodeSession]
  ] as const)('%s it leaves that document and its history', async (_label, close) => {
    const session = createDOMCodeSession(store)
    await preview(session)
    const restored = restore()
    close(store, session)
    expect(store.graph).toBe(restored)
    expect(pageName()).toBe('Restored')
    expect(undoSteps()).toBe(1)
  })
})
