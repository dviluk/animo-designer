import { afterEach, beforeEach, expect, test } from 'bun:test'

import { effectScope, shallowRef, type EffectScope } from 'vue'

import { createEditor, type Editor } from '@open-pencil/core'
import { getNodeOrThrow } from '@open-pencil/test-support/assert'
import { asDouble } from '@open-pencil/test-support/doubles'

import { useCanvasInput } from '#vue/canvas/useCanvasInput'

let scope: EffectScope
let editor: Editor

beforeEach(() => {
  const window = Object.assign(new EventTarget(), {
    innerWidth: 1024,
    innerHeight: 768,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    },
    cancelAnimationFrame: () => undefined
  })
  Object.assign(globalThis, {
    window,
    document: { querySelector: () => null },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame
  })
  scope = effectScope()
  editor = createEditor()
})

afterEach(() => {
  scope.stop()
  editor.dispose()
  for (const name of ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame'])
    Reflect.deleteProperty(globalThis, name)
})

/** Drags the bottom right corner of a new 50 by 50 layer 20 further each way, still pressed. */
function startResizing() {
  const canvas = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1024, height: 768 }),
    focus: () => undefined,
    style: {}
  })
  const none = () => null
  const input = scope.run(() =>
    useCanvasInput(shallowRef(asDouble<HTMLCanvasElement>(canvas)), editor, none, none, none)
  )
  const { id } = editor.graph.createNode('RECTANGLE', editor.state.currentPageId, {
    x: 100,
    y: 100,
    width: 50,
    height: 50
  })
  editor.select([id])
  const { panX, panY, zoom } = editor.state
  for (const [type, corner] of [
    ['mousedown', 150],
    ['mousemove', 170]
  ] as const) {
    const at = { clientX: corner * zoom + panX, clientY: corner * zoom + panY }
    canvas.dispatchEvent(
      Object.assign(new Event(type, { cancelable: true }), { button: 0, buttons: 1, ...at })
    )
  }
  const size = () => getNodeOrThrow(editor.graph, id).width
  return { drag: () => input?.drag.value?.type ?? null, size }
}

test.each([
  ['paused', (refused: boolean) => editor.setEditsPaused(refused)],
  ['refused for good', (refused: boolean) => editor.setReadOnly(refused)]
] as const)(
  'a resize under way when edits are %s is taken back, and leaves no step',
  (_, refuse) => {
    const { drag, size } = startResizing()
    expect([drag(), size()]).toEqual(['resize', 70])

    refuse(true)
    expect([drag(), size()]).toEqual([null, 50])
    refuse(false)
    expect(editor.undo.peekUndo()).toBeUndefined()
    expect(editor.undo.isBatching).toBe(false)
  }
)
