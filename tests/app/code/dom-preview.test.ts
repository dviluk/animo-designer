import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import * as figModule from '@open-pencil/core/io/formats/fig'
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
import { showPage } from '#tests/helpers/collab/component-tabs'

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

describe('a document that is only previewed', () => {
  const counted = async () => {
    await Promise.resolve()
    return store.hasUnsavedChanges()
  }

  test('counts as saved, during the preview and after it', async () => {
    renamePage('Drawn')
    store.markDocumentSaved()
    const session = createDOMCodeSession(store)
    await preview(session)
    store.updateNodeWithUndo(store.state.currentPageId, { name: 'Code preview' })
    store.graph.createNode('FRAME', store.state.currentPageId)
    await preview(session)
    expect(await counted()).toBe(false)
    resetDOMCodePreview(store, session)
    expect(await counted()).toBe(false)

    store.undoAction()
    expect(await counted()).toBe(true)
  })

  test('counts as unsaved where it was, until it is saved', async () => {
    renamePage('Drawn')
    const session = createDOMCodeSession(store)
    await preview(session)
    expect(await counted()).toBe(true)
    store.markDocumentSaved()
    resetDOMCodePreview(store, session)
    expect(await counted()).toBe(false)
  })

  test('counts as changed by what others draw in it meanwhile', async () => {
    store.markDocumentSaved()
    const { graph } = store
    const session = createDOMCodeSession(store)
    await preview(session)
    graph.createNode('FRAME', graph.getPages()[0].id)
    expect(await counted()).toBe(true)
    resetDOMCodePreview(store, session)
    expect(await counted()).toBe(true)
  })

  test('counts as changed once the preview is kept', async () => {
    store.markDocumentSaved()
    const session = createDOMCodeSession(store)
    await preview(session)
    commitDOMCodeSession(store, session)
    expect(await counted()).toBe(true)
  })
})

describe('a document that was previewed goes back to saved', () => {
  /** Whether an edit made now and undone leaves it saved, as it would without the preview. */
  async function undoneIsSaved() {
    store.markDocumentSaved()
    store.updateNodeWithUndo(store.graph.getPages()[0].id, { name: 'Drawn since' })
    await Promise.resolve()
    expect(store.hasUnsavedChanges()).toBe(true)
    store.undoAction()
    await Promise.resolve()
    return !store.hasUnsavedChanges()
  }

  test('once the preview is closed', async () => {
    const session = createDOMCodeSession(store)
    await preview(session)
    resetDOMCodePreview(store, session)
    expect(await undoneIsSaved()).toBe(true)
  })

  test('once the preview is kept', async () => {
    const session = createDOMCodeSession(store)
    await preview(session)
    commitDOMCodeSession(store, session)
    expect(await undoneIsSaved()).toBe(true)
  })
})

test('a save right after a preview is kept draws its picture from a page that is there', async () => {
  const drawn: (string | undefined)[] = []
  const { exportFigFile } = figModule
  spyOn(figModule, 'exportFigFile').mockImplementation((graph, options) => {
    drawn.push(graph.getNode(options?.pageId ?? '')?.name)
    return exportFigFile(graph, options)
  })
  const session = createDOMCodeSession(store)
  await preview(session)
  commitDOMCodeSession(store, session)
  await store.saveFigFileCopy(async () => undefined)
  expect(drawn).toEqual(['Code preview'])
})

test('a library someone enabled during the preview is read once it is closed', async () => {
  let read = 0
  store.onEditorEvent('document:libraries-changed', () => read++)
  const session = createDOMCodeSession(store)
  await preview(session)
  expect(read).toBe(0)
  resetDOMCodePreview(store, session)
  expect(read).toBe(1)
})

test('a document whose page someone deleted during the preview shows its first one', async () => {
  const { graph } = store
  const [first] = graph.getPages()
  const { id } = graph.addPage('Second')
  await showPage(store, 'Second')
  const session = createDOMCodeSession(store)
  await preview(session)
  graph.deleteNode(id)
  resetDOMCodePreview(store, session)
  expect(store.graph).toBe(graph)
  expect(store.state.currentPageId).toBe(first.id)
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
