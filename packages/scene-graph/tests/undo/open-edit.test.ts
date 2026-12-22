import { expect, test } from 'bun:test'

import { createValueHistory } from '@open-pencil/test-support/undo'

test('an open edit records until it is ended, once', () => {
  const { undo } = createValueHistory()
  expect(undo.isRecording).toBe(false)

  const end = undo.openEdit()
  const other = undo.openEdit()
  expect(undo.isRecording).toBe(true)

  end()
  end()
  expect(undo.isRecording).toBe(true)
  other()
  expect(undo.isRecording).toBe(false)
})

test('a batch records as an open edit does', () => {
  const { undo } = createValueHistory()
  undo.beginBatch('Drag')
  expect(undo.isRecording).toBe(true)
  undo.commitBatch()
  expect(undo.isRecording).toBe(false)
})

test('the end of the last open edit is told, once each time', () => {
  const { undo } = createValueHistory()
  let closed = 0
  const stop = undo.onEditsClosed(() => closed++)

  const end = undo.openEdit()
  const other = undo.openEdit()
  expect(undo.hasOpenEdit).toBe(true)
  end()
  expect([undo.hasOpenEdit, closed]).toEqual([true, 0])
  other()
  other()
  expect([undo.hasOpenEdit, closed]).toEqual([false, 1])

  stop()
  undo.openEdit()()
  expect(closed).toBe(1)
})
