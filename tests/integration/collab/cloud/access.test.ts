import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { type DocumentPermission, RELAY_CLOSE } from '@open-pencil/cloud/contract'
import { ReadOnlyDocumentError, resolveEditorProfile } from '@open-pencil/core'
import * as figModule from '@open-pencil/core/io/formats/fig'
import { fetchStub } from '@open-pencil/test-support/fetch'

import {
  cloudRoomsRefused,
  leaveClosedRoom,
  leaveCloudRoom,
  openCloudDocumentRoom,
  startCloudRoom,
  watchCloudRooms
} from '@/app/cloud/rooms/live'
import { openCloudShareLink } from '@/app/cloud/sharing/link'
import { beginHoldingEdits } from '@/app/collab/held-edits'
import { roomForStore } from '@/app/collab/rooms'
import type { EditorStore } from '@/app/editor/session'
import { toast } from '@/app/shell/ui'
import {
  closeTab,
  createHomeTab,
  createTab,
  getActiveTabId,
  getTabsSnapshot,
  switchTab
} from '@/app/tabs'

import {
  settle as presented,
  useAutomationHandlerGlobals
} from '#tests/helpers/automation/handlers'
import { cloudDiscoveryFixture } from '#tests/helpers/cloud/discovery'
import {
  cleanups,
  closeAfterTest,
  cloudRoomId,
  runCleanups,
  savedLayerNames,
  startRelay,
  until,
  type Relay
} from '#tests/helpers/collab/cloud'
import { settle, showPage, tabReading, topLayer } from '#tests/helpers/collab/component-tabs'
import { serveDesign, shows } from '#tests/helpers/collab/design-server'
import { refused, storedRevision } from '#tests/helpers/collab/open-tab'
import { pagesOf, storedDesign } from '#tests/helpers/collab/two-pages'
import { clearToasts } from '#tests/helpers/toasts'

useAutomationHandlerGlobals()

beforeEach(() => {
  // The app reads a file in a worker, which this test has none of.
  spyOn(figModule, 'readFigFile').mockImplementation(async (opened: File) =>
    figModule.parseFigFile(await opened.arrayBuffer(), { populate: 'all' })
  )
})
afterEach(async () => {
  await runCleanups()
  clearToasts()
})

const cover = (store: EditorStore) => pagesOf(store.graph).Cover
const rename = (store: EditorStore, name: string, layer = 'Badge') =>
  store.updateNodeWithUndo(topLayer(store.graph, 'Cover', layer).id, { name })
const inRoom = (store: EditorStore) => roomForStore(store)?.settled.value === true
const mayEdit = (store: EditorStore) => resolveEditorProfile(store.state).edits
const said = () => toast.toasts.value.map(({ message }) => message)
/** The windows of whoever draws beside Grace, on computers of their own. */
const elsewhere = new WeakSet<EditorStore>()
/** Each window open on Grace's computer. */
const tabsHere = () => getTabsSnapshot().filter(({ store }) => !elsewhere.has(store))
/** Each of those that isn't Home, by its document. */
const windows = () => tabsHere().filter(({ store }) => store.graph.getPages().length > 1)

/** What is said once changes to `name` that never reached its room are in a tab of their own. */
const saidInTab = (why: string, name: string) => [
  expect.stringMatching(
    new RegExp(
      `^${why} Changes that hadn’t been sent are in the tab “${name}, unsaved changes .+”, which isn’t saved yet\\.$`
    )
  )
]

/** The ids of `tabs`, for a check: one that fails prints what it was given, and an editor takes gigabytes. */
const idsOf = (tabs: { id: string }[]) => tabs.map(({ id }) => id)

/** The one window beside `window`, closed once the test ends. */
function windowBeside(window: EditorStore): EditorStore {
  const [beside, ...more] = windows().filter(({ store }) => store !== window)
  cleanups.push(() => closeTab(beside.id, 'discard'))
  expect(idsOf(more)).toEqual([])
  return beside.store
}

/** Someone else at work in the design's room, on a computer of their own. */
async function joins(relay: Relay, documentId: string, name: string, file: Uint8Array) {
  const id = crypto.randomUUID()
  const store = await tabReading('this thread', file)
  // The app ends the room of a document no tab shows, as soon as any tab changes.
  const front = getActiveTabId()
  const tab = createTab(store)
  switchTab(front)
  elsewhere.add(store)
  cleanups.push(() => closeTab(tab.id, 'discard'))
  const room = openCloudDocumentRoom(store, {
    roomId: cloudRoomId(documentId),
    transport: relay.join(documentId, name, 'edit', 'user', 0, { id }),
    permission: 'edit'
  })
  closeAfterTest(room)
  const { session } = room
  await until(() => session.settled.value)
  // A window takes the room's layers of a page as it shows that page.
  await showPage(store, 'Cover')
  await settle()
  return { id, store, session }
}

/** Grace's window on a design Ada and Ben draw in too. */
async function threeDraw() {
  const file = await storedDesign()
  const served = await serveDesign(file, { name: 'Lobby' })
  const window = await served.open()
  void startCloudRoom(window)
  await shows(() => inRoom(window))
  await settle()
  const others = (name: string) => joins(served.relay(), served.documentId, name, file)
  return { file, served, window, ada: await others('Ada'), ben: await others('Ben'), others }
}

/** What the server keeps besides the design, and what this device does. */
async function copies(served: Awaited<ReturnType<typeof serveDesign>>) {
  const kept = await served.kept()
  return [
    ...kept.filter(({ original }) => !original).map(({ pages }) => pages?.Cover),
    ...(await served.deviceCopies()).map(({ pages }) => pages?.Cover)
  ]
}

describe('someone whose access to a design is taken back', () => {
  test('is out at once, told so, and saves nothing more, while the others go on', async () => {
    const { served, window, ada, ben, others } = await threeDraw()
    rename(window, 'Grace')
    await settle()
    const saved = (await served.history()).length
    const requests = served.requests.length
    await served.changeAccess(null)
    await until(() => said().length > 0)

    expect(said()).toEqual([
      'You no longer have access to “Lobby”. This tab can’t edit or save it anymore.'
    ])
    expect(roomForStore(window)).toBeUndefined()
    expect(cloudRoomsRefused.value.has(window)).toBe(true)
    expect(() => rename(window, 'Lost', 'Card')).toThrow(ReadOnlyDocumentError)
    // Closing it asks nothing: what it changed reached the room.
    expect(window.hasUnsavedChanges()).toBe(false)

    rename(ada.store, 'Ada', 'Card')
    await settle()
    expect(cover(ben.store)).toEqual(['Ada 40x40', 'Grace 40x40'])
    expect(cover(window)).toEqual(['Card 40x40', 'Grace 40x40'])
    for (const { store, session } of [ada, ben]) {
      expect(session.settled.value).toBe(true)
      expect(mayEdit(store)).toBe(true)
    }
    // Whoever opens the design now meets them in the room they never left.
    expect(cover((await others('Eve')).store)).toEqual(['Ada 40x40', 'Grace 40x40'])

    expect(
      served.requests.slice(requests).filter((made) => /^(PUT|DELETE)|uploads/.test(made))
    ).toEqual([])
    expect(await served.history()).toHaveLength(saved)
    expect(await copies(served)).toEqual([])
    expect(windows()).toHaveLength(1)
  })

  test('is out unnoticed by whoever draws beside them', async () => {
    const { served, window, ada, ben } = await threeDraw()
    const room = roomForStore(window)
    const { graph } = window
    rename(ben.store, 'Ben')
    await settle()
    await served.relay().changeAccess(served.documentId, { userId: ben.id }, null)
    await until(() => !ben.store.state.roomKeepsEdits)

    rename(window, 'Grace', 'Card')
    await settle()
    expect(cover(ada.store)).toEqual(['Grace 40x40', 'Ben 40x40'])
    rename(ada.store, 'Ada', 'Grace')
    await settle()
    expect(cover(window)).toEqual(['Ada 40x40', 'Ben 40x40'])
    // The same document in the same room: nothing was read again.
    expect(window.graph).toBe(graph)
    expect(roomForStore(window)).toBe(room)
    expect(await copies(served)).toEqual([])
    expect(said()).toEqual([])
  })

  test('keeps what never reached the room, in a tab of its own', async () => {
    const { served, window } = await threeDraw()
    rename(window, 'Sent')
    await settle()
    await served.disconnect()
    await shows(() => !window.state.roomKeepsEdits)
    rename(window, 'Offline', 'Card')
    await served.changeAccess(null)
    await served.reconnect()
    await shows(() => said().length > 0)

    expect(said()).toEqual(saidInTab('You no longer have access to “Lobby”\\.', 'Lobby'))
    expect(mayEdit(window)).toBe(false)
    const beside = windowBeside(window)
    expect(cover(beside)).toEqual(['Offline 40x40', 'Sent 40x40'])
    expect(beside.getStorageBinding()).toBeNull()
    expect(beside.hasUnsavedChanges()).toBe(true)
  })

  test('is left to look at what they had while the server can’t say more', async () => {
    const { served, window, ada } = await threeDraw()
    rename(window, 'Grace')
    await settle()
    const saved = (await served.history()).length
    served.refuseTickets(true)
    await served.changeAccess(null)
    await until(() => !mayEdit(window))
    await settle()

    expect(() => rename(window, 'Lost', 'Card')).toThrow(ReadOnlyDocumentError)
    expect(cloudRoomsRefused.value.has(window)).toBe(true)
    expect(window.state.autosaveEnabled).toBe(false)
    expect(window.hasUnsavedChanges()).toBe(false)
    rename(ada.store, 'Ada', 'Card')
    await settle()
    expect(cover(window)).toEqual(['Card 40x40', 'Grace 40x40'])
    expect(await served.history()).toHaveLength(saved)
    expect(await copies(served)).toEqual([])
    // Nothing says yet that their access is what ended.
    expect(said()).toEqual([])
  })

  test('stays in the room to look when they may still view', async () => {
    const { served, window, ada } = await threeDraw()
    rename(window, 'Grace')
    await settle()
    await served.changeAccess('view')
    await shows(() => inRoom(window) && !mayEdit(window))
    await settle()

    expect(() => rename(window, 'Lost', 'Card')).toThrow(ReadOnlyDocumentError)
    rename(ada.store, 'Ada', 'Card')
    await until(() => cover(window)[0] === 'Ada 40x40')
    expect(cover(window)).toEqual(['Ada 40x40', 'Grace 40x40'])
    expect(cover(ada.store)).toEqual(['Ada 40x40', 'Grace 40x40'])
    expect(cloudRoomsRefused.value.has(window)).toBe(false)

    // Opened again, it has nothing of theirs left to keep.
    await served.close(window)
    const again = await served.open()
    void startCloudRoom(again)
    await shows(() => inRoom(again) && !mayEdit(again))
    await settle()
    expect(cover(again)).toEqual(['Ada 40x40', 'Grace 40x40'])
    expect(said()).toEqual([])
    expect(await copies(served)).toEqual([])
  })
})

describe('someone who may only view a design from now on', () => {
  test('keeps what they drew without a connection in a tab of its own', async () => {
    const { served, window } = await threeDraw()
    rename(window, 'Sent')
    await settle()
    await served.disconnect()
    await shows(() => !window.state.roomKeepsEdits)
    rename(window, 'Offline', 'Card')
    await served.restartRelay()
    await served.changeAccess('view')
    await served.reconnect()
    await shows(() => inRoom(window) && !mayEdit(window))
    await settle()

    expect(said()).toEqual(saidInTab('You can only view “Lobby” now\\.', 'Lobby'))
    const beside = windowBeside(window)
    expect(cover(beside)).toEqual(['Offline 40x40', 'Sent 40x40'])
    expect(beside.getStorageBinding()).toBeNull()
    expect(beside.hasUnsavedChanges()).toBe(true)
    expect(window.hasUnsavedChanges()).toBe(false)
    // The room never gets it, though this device's copy of the room goes on showing it here.
    const inTheRoom = savedLayerNames(served.relay(), served.documentId)
    expect(inTheRoom).toContain('Sent')
    expect(inTheRoom).not.toContain('Offline')
    expect(cover(window)).toEqual(['Offline 40x40', 'Sent 40x40'])
    expect(await copies(served)).toEqual([])
  })

  test('keeps what a window that closed saved on this device and never sent, once', async () => {
    const { served, window } = await threeDraw()
    await served.disconnect()
    await shows(() => !window.state.roomKeepsEdits)
    rename(window, 'Offline', 'Card')
    await window.saveFigFile()
    await served.close(window)
    await served.restartRelay()
    await served.changeAccess('view')
    await served.reconnect()
    const again = await served.open()
    void startCloudRoom(again)
    await shows(() => inRoom(again) && !mayEdit(again))
    await settle()

    const once = saidInTab('You can only view “Lobby” now\\.', 'Lobby')
    expect(said()).toEqual(once)
    expect(cover(windowBeside(again))).toEqual(['Offline 40x40', 'Badge 40x40'])
    expect(savedLayerNames(served.relay(), served.documentId)).not.toContain('Offline')

    await served.close(again)
    const later = await served.open()
    void startCloudRoom(later)
    await shows(() => inRoom(later) && !mayEdit(later))
    await settle()
    expect(said()).toEqual(once)
  })

  test('keeps what a window that closed never sent, though the next one’s room never answered', async () => {
    const { served, window } = await threeDraw()
    await served.disconnect()
    await shows(() => !window.state.roomKeepsEdits)
    rename(window, 'Offline', 'Card')
    await window.saveFigFile()
    await served.close(window)
    // The server lets the next window in and takes no file from it, while the relay is still down.
    served.refuseUploads()
    await served.reconnect()
    const again = await served.open()
    void startCloudRoom(again)
    await shows(() => roomForStore(again) !== undefined)
    await served.changeAccess('view')
    await served.restartRelay()
    await shows(() => inRoom(again) && !mayEdit(again))
    await settle()

    expect(said()).toEqual(saidInTab('You can only view “Lobby” now\\.', 'Lobby'))
    expect(cover(windowBeside(again))).toEqual(['Offline 40x40', 'Badge 40x40'])
    expect(savedLayerNames(served.relay(), served.documentId)).not.toContain('Offline')
  })

  test('keeps what they drew before the server could say so, once a copy can be made', async () => {
    const served = await serveDesign(await storedDesign(), { name: 'Lobby', permission: 'view' })
    const window = await served.open()
    served.refuseTickets(true)
    await startCloudRoom(window).catch(() => undefined)
    rename(window, 'Early')
    served.refuseTickets(false)
    spyOn(window, 'buildFigBytes').mockRejectedValueOnce(new Error('Out of memory'))
    const failed = startCloudRoom(window).catch((error: unknown) => error)
    expect(await presented(failed)).toEqual(new Error('Out of memory'))
    expect(said()).toEqual([])
    void startCloudRoom(window)
    await shows(() => inRoom(window) && !mayEdit(window))

    expect(said()).toEqual(saidInTab('You can only view “Lobby” now\\.', 'Lobby'))
    expect(cover(windowBeside(window))).toEqual(['Card 40x40', 'Early 40x40'])
    expect(await served.history()).toHaveLength(1)
  })
})

describe('what one window of someone left on this device as it closed without a connection', () => {
  test.each([
    ['view', 'You can only view “Lobby” now\\.'],
    [null, 'You no longer have access to “Lobby”\\.']
  ] as const)('goes to a tab of its own when their access becomes %s', async (access, why) => {
    const served = await serveDesign(await storedDesign(), { name: 'Lobby' })
    const [closing, window] = [await served.open(), await served.openAnother()]
    for (const each of [closing, window]) {
      void startCloudRoom(each)
      await shows(() => inRoom(each))
    }
    await settle()
    await served.disconnect()
    await shows(() => !closing.state.roomKeepsEdits && !window.state.roomKeepsEdits)
    rename(closing, 'Closed', 'Card')
    closing.state.autosaveEnabled = true
    await closing.saveFigFile()
    await served.close(closing)
    await served.restartRelay()
    await served.changeAccess(access)
    await served.reconnect()
    await shows(() => windows().length > 1)
    await settle()

    expect(said().at(-1)).toEqual(saidInTab(why, 'Lobby')[0])
    expect(cover(windowBeside(window))).toEqual(['Closed 40x40', 'Badge 40x40'])
    expect(mayEdit(window)).toBe(false)
  })
})

test('a file still being built as its window leaves the room says the relay had its edits', async () => {
  const { served, window } = await threeDraw()
  rename(window, 'Grace')
  await settle()
  const saving = window.saveFigFile()
  leaveCloudRoom(window)
  await saving
  expect((await served.local.getMeta(served.documentId))?.editsIn).toBe('relay')
})

test('a window put out before its room took its edits asks before it closes', async () => {
  const served = await serveDesign(await storedDesign())
  const window = await served.open()
  beginHoldingEdits(window)
  rename(window, 'Early')
  await leaveClosedRoom(window, RELAY_CLOSE.unauthorized, {
    documentId: served.documentId,
    permission: 'edit',
    canSave: true,
    nextTicket: () => Promise.reject(new Error('The server is down')),
    isTurnedAway: () => false
  })
  expect(mayEdit(window)).toBe(false)
  expect(window.hasUnsavedChanges()).toBe(true)
})

test('a window that signs out leaves the room its edits, and makes one copy at most', async () => {
  const file = await storedDesign()
  const served = await serveDesign(file)
  const window = await served.open()
  cleanups.push(watchCloudRooms())
  await shows(() => inRoom(window))
  await until(() => window.state.autosaveEnabled && window.state.roomKeepsEdits)
  rename(window, 'First')
  await shows(() => !window.hasUnsavedChanges())
  await settle()
  // Its next save is a minute off.
  rename(window, 'Mine', 'First')
  await settle()
  expect(window.hasUnsavedChanges()).toBe(true)
  const before = await served.local.getMeta(served.documentId)
  await served.signOut()
  await shows(() => roomForStore(window) === undefined)
  await settle()
  // The relay keeps the edit, so the device's file is the one it was.
  expect(window.hasUnsavedChanges()).toBe(false)
  expect((await served.local.getMeta(served.documentId))?.revision).toBe(before?.revision)

  await served.signIn()
  await shows(() => inRoom(window))
  await settle()
  expect(cover(window)).toEqual(['Card 40x40', 'Mine 40x40'])
  expect(await copies(served)).toEqual([])
  expect(said()).toEqual([])
})

describe('a design opened by a link that is taken back', () => {
  const ORIGIN = 'https://link-access.example.com'

  /** Grace, a guest, draws with Ada in a design she opened by its link. */
  async function guestDraws() {
    const documentId = crypto.randomUUID()
    const shareId = crypto.randomUUID()
    const file = await storedDesign()
    let relay = await startRelay()
    let access: DocumentPermission | null = 'edit'
    const server = {
      '/.well-known/openpencil': async () => Response.json(cloudDiscoveryFixture(ORIGIN)),
      '/file': async () => new Response(Uint8Array.from(file)),
      '/document': async () => {
        const principal = { kind: 'guest', guestId: 'grace', name: 'Grace' }
        const link = { permission: access, linkPermission: access }
        return Response.json({
          resolution: { documentId, principal, roomEpoch: 0, ...link },
          document: { ...(await storedRevision(documentId, file, `${ORIGIN}/file`)), roomEpoch: 0 }
        })
      },
      '/collaboration-ticket': async () => {
        if (!access) return refused(403, 'share_invalid')
        const guest = { id: 'grace', shareId }
        const ticket = await relay.tickets(documentId, 'Grace', access, 'guest', 0, guest)()
        return Response.json({ ticket })
      }
    }
    const requests = spyOn(globalThis, 'fetch').mockImplementation(
      fetchStub(async (input) => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input))
        const route = Object.entries(server).find(([path]) => pathname.endsWith(path))
        return route ? route[1]() : refused(404, 'not_found')
      })
    )
    cleanups.push(() => requests.mockRestore())
    createHomeTab()
    const before = new Set(getTabsSnapshot().map(({ id }) => id))
    const opened = () => tabsHere().filter(({ id }) => !before.has(id))
    cleanups.push(async () => {
      for (const { id } of opened()) await closeTab(id, 'discard')
    })
    await presented(openCloudShareLink({ shareId, server: ORIGIN, secret: 'secret' }))
    const [{ store: window }] = opened()
    await until(() => inRoom(window))
    const ada = await joins(relay, documentId, 'Ada', file)
    return {
      window,
      ada,
      opened,
      inTheRoom: () => savedLayerNames(relay, documentId),
      stopRelay: () => relay.close(),
      /** The relay runs again, with the room as it had saved it. */
      async restartRelay() {
        relay = await startRelay(relay.rooms)
      },
      async changeLink(to: DocumentPermission | null) {
        access = to
        await relay.changeAccess(documentId, { shareId }, to)
      }
    }
  }

  test('puts its guest out at once, and leaves the member drawing', async () => {
    const { window, ada, opened, changeLink } = await guestDraws()
    rename(window, 'Grace')
    await settle()
    await changeLink(null)
    await until(() => said().length > 0)
    expect(said()).toEqual([
      'You no longer have access to “Design”. This tab can’t edit or save it anymore.'
    ])
    expect(mayEdit(window)).toBe(false)
    rename(ada.store, 'Ada', 'Card')
    await settle()
    expect(cover(ada.store)).toEqual(['Ada 40x40', 'Grace 40x40'])
    expect(cover(window)).toEqual(['Card 40x40', 'Grace 40x40'])
    // What they drew is in the design, so no tab is made for it.
    expect(opened()).toHaveLength(1)
  })

  test('that only shows the design now lets its guest look on', async () => {
    const { window, ada, opened, changeLink } = await guestDraws()
    await changeLink('view')
    await shows(() => inRoom(window) && !mayEdit(window))
    rename(ada.store, 'Ada', 'Card')
    await until(() => cover(window)[0] === 'Ada 40x40')
    expect(said()).toEqual([])
    expect(opened()).toHaveLength(1)
  })

  test('that only shows the design now keeps what its guest drew without a connection', async () => {
    const { window, opened, inTheRoom, stopRelay, restartRelay, changeLink } = await guestDraws()
    rename(window, 'Sent')
    await settle()
    await stopRelay()
    await shows(() => !window.state.roomKeepsEdits)
    rename(window, 'Offline', 'Card')
    await restartRelay()
    await changeLink('view')
    await shows(() => inRoom(window) && !mayEdit(window))

    expect(said()).toEqual(saidInTab('You can only view “Design” now\\.', 'Design'))
    const [beside, ...more] = opened().filter(({ store }) => store !== window)
    expect(idsOf(more)).toEqual([])
    expect(cover(beside.store)).toEqual(['Offline 40x40', 'Sent 40x40'])
    expect(beside.store.hasUnsavedChanges()).toBe(true)
    expect(inTheRoom()).toContain('Sent')
    expect(inTheRoom()).not.toContain('Offline')
  })
})
