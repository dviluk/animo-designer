/**
 * A stored design that goes back to an earlier version while a window shows a preview of HTML/CSS
 * in place of it, as the Code panel does.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import * as figModule from '@open-pencil/core/io/formats/fig'

import { startCloudRoom, watchCloudRooms } from '@/app/cloud/rooms/live'
import {
  commitDOMCodeSession,
  createDOMCodeSession,
  previewDOMCode,
  resetDOMCodePreview
} from '@/app/code/dom-preview'
import { roomForStore } from '@/app/collab/rooms'
import { areEditsPaused } from '@/app/editor/edit-pause'
import type { EditorStore } from '@/app/editor/session'
import { closeTab, createTab } from '@/app/tabs'

import { useAutomationHandlerGlobals } from '#tests/helpers/automation/handlers'
import { stubHTMLImporter } from '#tests/helpers/code-preview'
import {
  cleanups,
  openRoom,
  type Relay,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import { settle, tabReading, topLayer } from '#tests/helpers/collab/component-tabs'
import { serveDesign, shows } from '#tests/helpers/collab/design-server'
import { everywhere, graceMeetsRoom, pagesOf, storedDesign } from '#tests/helpers/collab/two-pages'
import { clearToasts } from '#tests/helpers/toasts'

useAutomationHandlerGlobals()

beforeEach(() => {
  // The app reads a file in a worker, which this test has none of.
  spyOn(figModule, 'readFigFile').mockImplementation(async (opened: File) =>
    figModule.parseFigFile(await opened.arrayBuffer(), { populate: 'all' })
  )
  stubHTMLImporter()
})
afterEach(async () => {
  await runCleanups()
  clearToasts()
})

const APPROVED = ['Card 300x40', 'Badge 40x40']
const OLDER = { Cover: ['Card 40x40', 'Badge 40x40'], More: ['Six 40x40', 'Seven 40x40'] }

const PREVIEWED = { 'Code preview': ['Written 20x20'] }

const cover = (store: EditorStore) => pagesOf(store.graph).Cover
const rename = (store: EditorStore, name: string) =>
  store.updateNodeWithUndo(topLayer(store.graph, 'Cover', 'Badge').id, { name })

/** A window in its design's room, and the approved version the design is about to go back to. */
async function design() {
  const file = await storedDesign()
  const graph = await figModule.parseFigFile(Uint8Array.from(file).buffer, { populate: 'all' })
  graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 300 })
  const approved = await figModule.exportFigFile(graph)
  const served = await serveDesign(file)
  const window = await served.open()
  void startCloudRoom(window)
  await shows(() => roomForStore(window)?.settled.value === true)
  await settle()
  return { ...served, file, window, approved }
}
type Design = Awaited<ReturnType<typeof design>>

/** The design's cover as the server keeps it, and those of the copies beside it. */
async function kept(served: Design) {
  const documents = await served.kept()
  return {
    design: documents.find(({ original }) => original)?.pages?.Cover,
    copies: documents.filter(({ original }) => !original).map(({ pages }) => pages)
  }
}
type Kept = Awaited<ReturnType<typeof kept>>

/** Waits until what the server keeps is as `holds` says, which a test can only ask it. */
async function keeps(served: Design, holds: (now: Kept) => boolean): Promise<Kept> {
  for (let now = await kept(served); ; now = await kept(served)) {
    if (holds(now)) return now
    await settle()
  }
}

async function preview(window: EditorStore) {
  const session = createDOMCodeSession(window)
  expect(await previewDOMCode(window, session, '<p>Written</p>', 'css')).toEqual({ ok: true })
  expect(pagesOf(window.graph)).toEqual(PREVIEWED)
  return session
}

/** What someone who opened `file` finds in the document's room. */
async function newcomerSees(relay: Relay, documentId: string, file: Uint8Array) {
  const eve = await tabReading('this thread', file)
  const { session } = openRoom(relay, eve, { documentId, name: 'Eve' })
  await until(() => session.hasDocument.value && session.roomHasDocument())
  await settle()
  return pagesOf(eve.graph)
}

/** Waits until the window is in the design's new room and shows its approved version. */
async function movesOn(window: EditorStore) {
  await shows(
    () => roomForStore(window)?.settled.value === true && cover(window)?.[0] === APPROVED[0]
  )
  await settle()
}

for (const [label, close] of [
  ['closed', resetDOMCodePreview],
  ['kept', commitDOMCodeSession]
] as const) {
  test(`the version the design went back to stays when the preview is ${label}`, async () => {
    const served = await design()
    const { window } = served
    const session = await preview(window)
    served.restore(served.approved)
    await movesOn(window)
    close(window, session)
    await settle()
    expect(cover(window)).toEqual(APPROVED)
    const { design: now, copies } = await kept(served)
    expect(now).toEqual(APPROVED)
    // The window counts as edited since the preview, so the older version may go to a copy.
    for (const copy of copies) expect(copy).toEqual(OLDER)

    rename(window, 'After')
    await window.saveFigFile()
    const saved = await keeps(served, ({ design: cards }) => cards?.[1] === 'After 40x40')
    expect(saved.design).toEqual(['Card 300x40', 'After 40x40'])
  })
}

test('what was drawn before the preview goes to a copy, as without one', async () => {
  const served = await design()
  const { window } = served
  rename(window, 'Last minute')
  await settle()
  await preview(window)
  served.restore(served.approved)
  await movesOn(window)
  const { design: now, copies } = await keeps(served, (server) => Boolean(server.copies[0]))
  expect(now).toEqual(APPROVED)
  expect(copies.map((pages) => pages?.Cover)).toEqual([['Card 40x40', 'Last minute 40x40']])
})

test('a preview that is ready as the design goes back leaves the restored version in view', async () => {
  const served = await design()
  const { window } = served
  const laidOut = Promise.withResolvers<undefined>()
  stubHTMLImporter(laidOut.promise)
  const session = createDOMCodeSession(window)
  const previewed = previewDOMCode(window, session, '<p>Written</p>', 'css')
  served.restore(served.approved)
  await shows(() => areEditsPaused(window))
  laidOut.resolve(undefined)
  await movesOn(window)
  expect((await previewed).ok).toBe(false)
  commitDOMCodeSession(window, session)
  await settle()
  expect(cover(window)).toEqual(APPROVED)
  expect((await kept(served)).design).toEqual(APPROVED)
})

describe('what was drawn signed out, with a preview shown since', () => {
  /** A window whose person signed out, drew, and previewed code. */
  async function drawnSignedOut() {
    const served = await design()
    const { window } = served
    cleanups.push(watchCloudRooms())
    await served.signOut()
    await shows(() => roomForStore(window) === undefined)
    rename(window, 'Signed out')
    await preview(window)
    return served
  }

  test('is in the design after signing in again', async () => {
    const served = await drawnSignedOut()
    const { window } = served
    await served.signIn()
    await shows(() => roomForStore(window)?.settled.value === true)
    await settle()
    const drawn = ['Card 40x40', 'Signed out 40x40']
    expect(cover(window)).toEqual(drawn)
    expect((await kept(served)).copies).toEqual([])
    const seen = await newcomerSees(served.relay(), served.documentId, served.file)
    expect(seen.Cover).toEqual(drawn)
  })

  test('goes to a copy when the design went back meanwhile', async () => {
    const served = await drawnSignedOut()
    served.restore(served.approved)
    await served.signIn()
    await movesOn(served.window)
    const { design: now, copies } = await keeps(served, (server) => Boolean(server.copies[0]))
    expect(now).toEqual(APPROVED)
    expect(copies.map((pages) => pages?.Cover)).toEqual([['Card 40x40', 'Signed out 40x40']])
  })
})

test('an empty room gets the design, not the preview shown over it', async () => {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const tab = await tabReading('this thread', file)
  await preview(tab)
  const room = openRoom(relay, tab, { documentId, name: 'Grace' })
  await until(() => room.session.roomHasDocument())
  await settle()
  expect(cover(tab)).toEqual(OLDER.Cover)
  expect((await newcomerSees(relay, documentId, file)).Cover).toEqual(OLDER.Cover)
})

test('a room that answers during a preview gets what was drawn before it', async () => {
  const { seen } = await graceMeetsRoom({
    ada: (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 }),
    async grace(store) {
      rename(store, 'Drawn')
      await preview(store)
    }
  })
  expect(await seen()).toEqual(
    everywhere({ Cover: ['Card 240x40', 'Drawn 40x40'], More: OLDER.More })
  )
})

test('a new design first saved during a preview holds the page the preview showed', async () => {
  const served = await design()
  const place = served.window.getStorageBinding()
  if (!place) throw new Error('Expected a stored design')
  const { id: tabId, store } = createTab()
  cleanups.push(() => closeTab(tabId, 'discard'))
  const documentId = crypto.randomUUID()
  store.setStorageDocumentSource({ ...place, documentId }, 'New')
  const session = await preview(store)
  expect(await store.saveFigFile()).toBe(true)

  void startCloudRoom(store)
  await shows(() => roomForStore(store)?.settled.value === true)
  await settle()
  expect(pagesOf(store.graph)).toEqual(PREVIEWED)
  commitDOMCodeSession(store, session)
  expect(pagesOf(store.graph)).toEqual(PREVIEWED)
  expect(await newcomerSees(served.relay(), documentId, served.file)).toEqual(PREVIEWED)

  await store.saveFigFile()
  await settle()
  const saved = (await served.kept()).find(({ id }) => id === documentId)
  expect(saved?.pages).toEqual(PREVIEWED)
})
