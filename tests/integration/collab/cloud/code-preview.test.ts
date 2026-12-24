/**
 * A stored design that goes back to an earlier version while a window shows a preview of HTML/CSS
 * in place of it, as the Code panel does.
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { isEqual } from 'es-toolkit'

import * as figModule from '@open-pencil/core/io/formats/fig'

import { openCloudDocumentRoom, startCloudRoom, watchCloudRooms } from '@/app/cloud/rooms/live'
import { saveVersion } from '@/app/cloud/versions/actions'
import {
  commitDOMCodeSession,
  createDOMCodeSession,
  previewDOMCode,
  resetDOMCodePreview
} from '@/app/code/dom-preview'
import { roomForStore } from '@/app/collab/rooms'
import { areEditsPaused } from '@/app/editor/edit-pause'
import type { EditorStore } from '@/app/editor/session'
import {
  closeTab,
  createTab,
  getActiveTabId,
  getTabById,
  getTabForStore,
  switchTab
} from '@/app/tabs'

import { useAutomationHandlerGlobals } from '#tests/helpers/automation/handlers'
import { stubHTMLImporter } from '#tests/helpers/code-preview'
import {
  cleanups,
  closeAfterTest,
  cloudRoomId,
  openRoom,
  type Relay,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import { settle, showPage, tabReading, topLayer } from '#tests/helpers/collab/component-tabs'
import { serveDesign, shows } from '#tests/helpers/collab/design-server'
import {
  everywhere,
  graceMeetsRoom,
  pagesOf,
  showEveryPage,
  storedDesign
} from '#tests/helpers/collab/two-pages'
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
  await showEveryPage(eve)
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
    // The window only previewed, so there is nothing of its own to keep.
    expect(copies).toEqual([])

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

for (const [answer, holds] of [
  ['save', PREVIEWED],
  ['discard', OLDER]
] as const) {
  test(`a design in its room closes during a preview when the person answers ${answer}`, async () => {
    const served = await design()
    const { window, documentId, file } = served
    await preview(window)
    const id = getTabForStore(window)?.id ?? ''
    await closeTab(id, answer)
    expect(getTabById(id) === undefined).toBe(true)
    expect(await newcomerSees(served.relay(), documentId, file)).toEqual(holds)
  })
}

describe('while a window previews code', () => {
  /** Ada, who draws in the design beside the window, on a computer of her own. */
  async function adaDraws(served: Design) {
    const ada = await tabReading('this thread', served.file)
    // The app ends the room of a document no tab shows, as soon as any tab changes.
    const front = getActiveTabId()
    const tab = createTab(ada)
    switchTab(front)
    cleanups.push(() => closeTab(tab.id, 'discard'))
    const { documentId } = served
    const room = openCloudDocumentRoom(ada, {
      roomId: cloudRoomId(documentId),
      transport: served.relay().join(documentId, 'Ada', 'edit', 'user', 0, {
        id: crypto.randomUUID()
      }),
      permission: 'edit'
    })
    closeAfterTest(room)
    await until(() => room.session.settled.value)
    await showPage(ada, 'Cover')
    await settle()
    return ada
  }

  const variablesOf = (store: EditorStore) =>
    [...store.graph.variables.values()].filter(({ deleted }) => !deleted).map(({ name }) => name)

  for (const [label, close] of [
    ['closed', resetDOMCodePreview],
    [
      'kept, then undone',
      (window: EditorStore, session: ReturnType<typeof createDOMCodeSession>) => {
        commitDOMCodeSession(window, session)
        window.undoAction()
      }
    ]
  ] as const) {
    test(`what others draw is in the design once the preview is ${label}`, async () => {
      const served = await design()
      const { window } = served
      const ada = await adaDraws(served)
      const session = await preview(window)

      const { graph } = ada
      const page = topLayer(graph, 'Cover', 'Card').parentId ?? ''
      ada.updateNodeWithUndo(topLayer(graph, 'Cover', 'Badge').id, { name: 'By Ada' })
      ada.recordEdit({ label: 'Draw' }, () => {
        graph.createNode('FRAME', page, { name: 'Added', width: 10, height: 10 })
        graph.deleteNode(topLayer(graph, 'Cover', 'Card').id)
      })
      await settle()
      expect(pagesOf(window.graph)).toEqual(PREVIEWED)
      expect(cover(ada)).toEqual(['By Ada 40x40', 'Added 10x10'])

      close(window, session)
      await settle()
      expect(cover(window)).toEqual(['By Ada 40x40', 'Added 10x10'])

      window.updateNodeWithUndo(topLayer(window.graph, 'Cover', 'By Ada').id, { width: 90 })
      await settle()
      const drawn = ['By Ada 90x40', 'Added 10x10']
      expect(cover(window)).toEqual(drawn)
      expect(cover(ada)).toEqual(drawn)
      const seen = await newcomerSees(served.relay(), served.documentId, served.file)
      expect(seen.Cover).toEqual(drawn)
    })
  }

  test('the design keeps its layers and variables for everyone', async () => {
    const served = await design()
    const { window } = served
    const ada = await adaDraws(served)
    window.recordEdit({ label: 'Add variable' }, () => {
      const sizes = window.graph.createCollection('Sizes')
      window.graph.createVariable('Gap', 'FLOAT', sizes.id, 8)
    })
    await settle()
    expect(variablesOf(ada)).toEqual(['Gap'])
    const drawn = pagesOf(ada.graph)

    const session = await preview(window)
    // Typing on shows a newer preview in place of the first.
    expect(await previewDOMCode(window, session, '<p>Written on</p>', 'css')).toEqual({ ok: true })
    await settle()
    expect(variablesOf(ada)).toEqual(['Gap'])
    expect(pagesOf(ada.graph)).toEqual(drawn)

    window.updateNodeWithUndo(topLayer(window.graph, 'Code preview', 'Written').id, { width: 30 })
    await settle()
    expect(variablesOf(ada)).toEqual(['Gap'])
    expect(pagesOf(ada.graph)).toEqual(drawn)

    resetDOMCodePreview(window, session)
    await settle()
    expect(variablesOf(window)).toEqual(['Gap'])
    expect(variablesOf(ada)).toEqual(['Gap'])
    expect(cover(window)).toEqual(OLDER.Cover)
  })
})

describe('during a preview the server gets the design', () => {
  const DRAWN = { Cover: ['Card 40x40', 'Drawn 40x40'], More: OLDER.More }

  /** A window that drew, then previewed code before anything saved what it drew. */
  async function drewAndPreviewed(served: Design) {
    rename(served.window, 'Drawn')
    await settle()
    return preview(served.window)
  }
  const stored = async (served: Design) =>
    (await served.kept()).find(({ original }) => original)?.pages

  test('when the person saves', async () => {
    const served = await design()
    const session = await drewAndPreviewed(served)
    expect(await served.window.saveFigFile()).toBe(true)
    await keeps(served, ({ design: cards }) => cards?.[1] === 'Drawn 40x40')
    expect(await stored(served)).toEqual(DRAWN)
    expect(served.window.hasUnsavedChanges()).toBe(false)

    resetDOMCodePreview(served.window, session)
    await settle()
    expect(served.window.hasUnsavedChanges()).toBe(false)
  })

  test('when it saves by itself', async () => {
    const file = await storedDesign()
    const served = await serveDesign(file)
    const window = await served.open()
    window.state.autosaveEnabled = true
    const alone = { ...served, file, window, approved: file }
    await drewAndPreviewed(alone)
    await keeps(alone, ({ design: cards }) => cards?.[1] !== 'Badge 40x40')
    expect(await stored(alone)).toEqual(DRAWN)
  })

  test('when a version is named', async () => {
    const served = await design()
    await drewAndPreviewed(served)
    const version = await saveVersion(served.window, { name: 'Approved', description: '' })
    expect(version.name).toBe('Approved')
    expect(await stored(served)).toEqual(DRAWN)
  })
})

test('a new design first saved during a preview keeps it once its room opens', async () => {
  const served = await design()
  const place = served.window.getStorageBinding()
  if (!place) throw new Error('Expected a stored design')
  const { id: tabId, store } = createTab()
  cleanups.push(() => closeTab(tabId, 'discard'))
  const documentId = crypto.randomUUID()
  store.setStorageDocumentSource({ ...place, documentId }, 'New')
  store.updateNodeWithUndo(store.state.currentPageId, { name: 'Empty' })
  await preview(store)
  expect(await store.saveFigFile()).toBe(true)
  /** What the server keeps of the new design once an upload changed it from `before`. */
  async function storedAfter(before?: unknown) {
    for (;;) {
      const pages = (await served.kept()).find(({ id }) => id === documentId)?.pages
      if (pages && !isEqual(pages, before)) return pages
      await settle()
    }
  }
  expect(await storedAfter()).toEqual({ Empty: [] })

  void startCloudRoom(store)
  await shows(() => roomForStore(store)?.settled.value === true)
  await settle()
  expect(pagesOf(store.graph)).toEqual(PREVIEWED)
  store.undoAction()
  expect(pagesOf(store.graph)).toEqual({ Empty: [] })
  store.redoAction()
  await settle()
  expect(await newcomerSees(served.relay(), documentId, served.file)).toEqual(PREVIEWED)
  await store.saveFigFile()
  expect(await storedAfter({ Empty: [] })).toEqual(PREVIEWED)
})
