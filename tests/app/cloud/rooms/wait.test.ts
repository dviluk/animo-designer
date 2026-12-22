import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import { resolveEditorProfile } from '@open-pencil/core'
import { SceneGraph } from '@open-pencil/scene-graph'
import { SECOND_MS } from '@open-pencil/std/timing'

import { awaitRoom, cloudRoomsAwaited, hasAwaitedRoom } from '@/app/cloud/rooms/wait'
import { areEditsPaused, untilEditsResume } from '@/app/editor/edit-pause'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

let store: EditorStore
/** What the clock reads. */
let now = 0

beforeEach(() => {
  now = 0
  store = createEditorStore(new SceneGraph())
  spyOn(performance, 'now').mockImplementation(() => now)
})

afterEach(() => {
  spyOn(performance, 'now').mockRestore()
  store.dispose()
})

const said = () => cloudRoomsAwaited.value.has(store)

/** Lets the wait's clock, which ticks four times a second, find itself `ms` on. */
async function tick(ms: number) {
  now += ms
  await new Promise((resolve) => {
    setTimeout(resolve, 0.3 * SECOND_MS)
  })
}

test('a room whose relay never greets the tab leaves the document open for editing after ten seconds', async () => {
  const wait = awaitRoom(store)
  wait.startClock()
  expect([areEditsPaused(store), said()]).toEqual([true, false])
  await tick(900)
  expect(said()).toBe(false)
  for (let second = 0; second < 9; second++) await tick(SECOND_MS)
  expect([areEditsPaused(store), said()]).toEqual([true, true])
  await tick(SECOND_MS)
  expect([areEditsPaused(store), said()]).toEqual([false, false])
  expect(resolveEditorProfile(store.state).editsPaused).toBe(false)
  wait.end()
})

test('a room whose relay has greeted the tab gets twenty seconds', async () => {
  const wait = awaitRoom(store)
  wait.startClock()
  wait.setRelayPresent(true)
  for (let second = 0; second < 19; second++) await tick(SECOND_MS)
  expect(areEditsPaused(store)).toBe(true)
  await tick(SECOND_MS)
  expect(areEditsPaused(store)).toBe(false)
}, 15_000)

test('a relay that greets and leaves gives the room the time it had, from the start', async () => {
  const wait = awaitRoom(store, { answerMs: 3 * SECOND_MS, greetedAnswerMs: 9 * SECOND_MS })
  wait.startClock()
  wait.setRelayPresent(true)
  await tick(SECOND_MS)
  wait.setRelayPresent(false)
  expect(areEditsPaused(store)).toBe(true)
  wait.setRelayPresent(true)
  for (let second = 0; second < 3; second++) await tick(SECOND_MS)
  expect(areEditsPaused(store)).toBe(true)
  // The shorter time is over by now, so editing opens at once.
  wait.setRelayPresent(false)
  expect(areEditsPaused(store)).toBe(false)
})

test('a window too busy to hear the room uses up one second of its time, not all of it', async () => {
  const wait = awaitRoom(store, { answerMs: 3 * SECOND_MS })
  wait.startClock()
  await tick(60 * SECOND_MS)
  expect(areEditsPaused(store)).toBe(true)
  await tick(60 * SECOND_MS)
  await tick(60 * SECOND_MS)
  expect(areEditsPaused(store)).toBe(false)
})

test('a tab nobody sees, which ticks once a minute, gives the room no longer', async () => {
  Object.assign(globalThis, { document: { visibilityState: 'hidden' } })
  try {
    awaitRoom(store).startClock()
    await tick(60 * SECOND_MS)
    expect(areEditsPaused(store)).toBe(false)
  } finally {
    Reflect.deleteProperty(globalThis, 'document')
  }
})

test('before its clock starts it waits as long as it takes, and says so', async () => {
  const wait = awaitRoom(store, { answerMs: 2 * SECOND_MS })
  for (let second = 0; second < 4; second++) await tick(SECOND_MS)
  expect([areEditsPaused(store), said()]).toEqual([true, true])
  wait.end()
  expect([areEditsPaused(store), said()]).toEqual([false, false])
})

test('waits that overlap end with the last one, and wake what waits for edits', async () => {
  const first = awaitRoom(store)
  const second = awaitRoom(store)
  let resumed = false
  const waiting = untilEditsResume(store).then(() => {
    resumed = true
    return undefined
  })
  first.end()
  first.end()
  await Promise.resolve()
  expect([areEditsPaused(store), resumed]).toEqual([true, false])
  second.end()
  await waiting
  expect(areEditsPaused(store)).toBe(false)
})

test('a tab whose server can’t be asked for a room waits again once it can', () => {
  awaitRoom(store).endOutOfReach()
  expect([areEditsPaused(store), hasAwaitedRoom(store)]).toEqual([false, false])
})

test('a tab has waited for the document it shows, not for one that takes its place', () => {
  awaitRoom(store).end()
  expect(hasAwaitedRoom(store)).toBe(true)
  store.replaceGraph(new SceneGraph())
  expect(hasAwaitedRoom(store)).toBe(false)
})
