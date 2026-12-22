import { afterEach, expect, test } from 'bun:test'

import { createEditor, type Editor, type Tool } from '@open-pencil/core'
import { asDouble } from '@open-pencil/test-support/doubles'

import { pressCanvasTool } from '#vue/canvas/tools/input'
import type { CanvasToolContext } from '#vue/canvas/tools/registry'
import type { DragState } from '#vue/shared/input/types'

let editor: Editor

afterEach(() => editor.dispose())

/** Presses at 10, 10 with `tool`, and says which drag that began. */
function press(tool: Tool, button = 0) {
  editor.setTool(tool)
  const drags: DragState['type'][] = []
  pressCanvasTool(
    { event: asDouble<MouseEvent>({ button }), cx: 10, cy: 10, sx: 10, sy: 10 },
    asDouble<CanvasToolContext>({
      editor,
      cursorOverride: { value: null },
      setDrag: (drag: DragState) => drags.push(drag.type)
    })
  )
  return drags
}

test('a tool that makes layers does nothing while edits are paused, and draws once they resume', () => {
  editor = createEditor()
  const layers = () => editor.graph.getChildren(editor.state.currentPageId).length
  editor.setEditsPaused(true)
  for (const tool of ['RECTANGLE', 'TEXT', 'STICKY', 'PENCIL', 'CONNECTOR', 'PEN'] as const) {
    expect(press(tool)).toEqual([])
    expect(editor.state.activeTool).toBe(tool)
  }
  expect(layers()).toBe(0)
  // A batch left open here would take the next edits into its own step.
  expect(editor.undo.isBatching).toBe(false)

  expect(press('HAND')).toEqual(['pan'])
  expect(press('RECTANGLE', 1)).toEqual(['pan'])

  editor.setEditsPaused(false)
  expect(press('RECTANGLE')).toEqual(['draw'])
  expect(layers()).toBe(1)
})
