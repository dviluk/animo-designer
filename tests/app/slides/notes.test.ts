import { afterEach, beforeEach, expect, test } from 'bun:test'

import { plugin } from 'bun'
import { createRenderer, h, type Ref } from 'vue'

import { SceneGraph } from '@open-pencil/scene-graph'
import {
  createSlide,
  createSlideGrid,
  createSlideRow,
  slideSettings
} from '@open-pencil/scene-graph/slides'
import { getNodeOrThrow } from '@open-pencil/test-support/assert'
import { asDouble } from '@open-pencil/test-support/doubles'

import { provideTabEditorStore } from '@/app/editor/active-store'
import { pauseEdits } from '@/app/editor/edit-pause'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

import { settle } from '#tests/helpers/async'

/** What the field's script gives its template. */
interface NotesField {
  draft: Ref<string>
  typing: Ref<boolean>
  slideId: Readonly<Ref<string | null>>
  commit(id: string | null): void
}

// The component's own script, compiled as Vue does it and without its template.
plugin({
  name: 'slide-notes-script',
  setup(build) {
    build.onLoad({ filter: /SlideNotes\.vue$/ }, async ({ path }) => {
      const { compileScript, parse } = await import('vue/compiler-sfc')
      const { descriptor } = parse(await Bun.file(path).text(), { filename: path })
      const { content } = compileScript(descriptor, { id: 'slide-notes', inlineTemplate: false })
      return { contents: content, loader: 'ts' }
    })
  }
})

/** Vue without a page: what it mounts is drawn nowhere. */
const { createApp } = createRenderer<object, object>({
  patchProp: () => undefined,
  insert: () => undefined,
  remove: () => undefined,
  createElement: () => ({}),
  createText: () => ({}),
  createComment: () => ({}),
  setText: () => undefined,
  setElementText: () => undefined,
  parentNode: () => null,
  nextSibling: () => null
})

let store: EditorStore
let app: ReturnType<typeof createApp>
let field: NotesField
let slide: string

const setNotes = (notes: string) =>
  store.graph.updateNode(slide, { slide: { skipped: false, notes, transition: null } })
const notes = () => slideSettings(getNodeOrThrow(store.graph, slide))?.notes

beforeEach(async () => {
  const graph = new SceneGraph()
  const page = graph.getPages()[0].id
  slide = createSlide(graph, createSlideRow(graph, createSlideGrid(graph, page).id).id).id
  store = createEditorStore(graph)
  setNotes('From the file')
  store.select([slide])
  const { default: component } = await import('@/components/slides/SlideNotes.vue')
  const { setup } = asDouble<{ setup(props: object, context: object): NotesField }>(component)
  const notesField = {
    setup(props: object, context: object) {
      field = setup(props, context)
      return () => null
    }
  }
  app = createApp({
    setup() {
      provideTabEditorStore(store)
      return () => h(notesField)
    }
  })
  app.mount({})
})

afterEach(() => {
  app.unmount()
  store.dispose()
})

test('leaving the notes without typing in a pause keeps the newer ones the room brings', async () => {
  const resume = pauseEdits(store)
  field.commit(field.slideId.value)
  setNotes('From the room')
  resume()
  await settle()
  expect(notes()).toBe('From the room')
})

test('notes typed as a pause began are saved once edits resume', async () => {
  field.draft.value = 'Typed'
  field.typing.value = true
  const resume = pauseEdits(store)
  field.commit(field.slideId.value)
  setNotes('From the room')
  resume()
  await settle()
  expect(notes()).toBe('Typed')
})
