import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { ReadOnlyDocumentError, resolveEditorProfile } from '@open-pencil/core'
import * as figModule from '@open-pencil/core/io/formats/fig'
import { createDeferred } from '@open-pencil/std/async'
import { SECOND_MS } from '@open-pencil/std/timing'
import { getNodeOrThrow } from '@open-pencil/test-support/assert'
import { fetchStub } from '@open-pencil/test-support/fetch'

import { openCloudShareLink } from '@/app/cloud/sharing/link'
import { roomForStore } from '@/app/collab/rooms'
import { toast } from '@/app/shell/ui'
import { closeTab, createHomeTab, getTabsSnapshot } from '@/app/tabs'

import {
  settle as presented,
  useAutomationHandlerGlobals
} from '#tests/helpers/automation/handlers'
import { cloudDiscoveryFixture } from '#tests/helpers/cloud/discovery'
import { cleanups, runCleanups, startRelay, until } from '#tests/helpers/collab/cloud'
import { settle, topLayer } from '#tests/helpers/collab/component-tabs'
import { refused, rushClock, storedRevision } from '#tests/helpers/collab/open-tab'
import { adaEdits, pagesOf, storedDesign } from '#tests/helpers/collab/two-pages'
import { clearToasts } from '#tests/helpers/toasts'

useAutomationHandlerGlobals()

const ORIGIN = 'https://share-link.example.com'
const PAUSED = /edits are paused/

/**
 * Answers a link's server with the version `newest` names and the tickets `ticket` gives out, or
 * the status one is refused with. Returns the paths it was asked for.
 */
function serveLink(
  documentId: string,
  newest: () => { file: Uint8Array; epoch: number },
  permission: 'edit' | 'view',
  ticket: () => Promise<CollaborationTicket | number>
) {
  const asked: string[] = []
  const shared = async () => ({
    resolution: {
      documentId,
      permission,
      linkPermission: permission,
      principal: { kind: 'guest', guestId: 'grace', name: 'Grace' },
      // The room the design was in as the link was made.
      roomEpoch: 0
    },
    document: {
      ...(await storedRevision(documentId, newest().file, `${ORIGIN}/file`)),
      roomEpoch: newest().epoch
    }
  })
  const requests = spyOn(globalThis, 'fetch').mockImplementation(
    fetchStub(async (input) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      asked.push(pathname)
      if (pathname === '/.well-known/openpencil') {
        return Response.json(cloudDiscoveryFixture(ORIGIN))
      }
      if (pathname === '/file') return new Response(Uint8Array.from(newest().file))
      if (pathname.endsWith('/document')) return Response.json(await shared())
      if (pathname.endsWith('/collaboration-ticket')) {
        const answer = await ticket()
        return typeof answer === 'number'
          ? refused(answer, 'refused')
          : Response.json({ ticket: answer })
      }
      return Response.json({ error: { code: 'not_found' } }, { status: 404 })
    })
  )
  cleanups.push(() => requests.mockRestore())
  return asked
}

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

/**
 * Grace's tab of a design she opened by its link. Each restore moves the design to a room of its
 * own, where the card is a pixel wider than in the one before.
 */
async function graceFollowsLink(restores: number, permission: 'edit' | 'view' = 'edit') {
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const relays: Awaited<ReturnType<typeof startRelay>>[] = []
  for (let epoch = 0; epoch <= restores; epoch++) {
    const relay = await startRelay()
    relays.push(relay)
    await adaEdits(
      relay,
      documentId,
      file,
      (graph) => graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 + epoch }),
      { epoch }
    )
  }
  let epoch = 0
  let held = createDeferred<undefined>()
  let joining = createDeferred<undefined>()
  let transportAsks = false
  const newest = () => ({ file, epoch })
  serveLink(documentId, newest, permission, async () => {
    const ticket = await relays[epoch].tickets(documentId, 'Grace', permission, 'guest', epoch)()
    // The room's own transport learns of a restore at once; a join waits.
    if (transportAsks) transportAsks = false
    else {
      joining.resolve(undefined)
      await held.promise
    }
    return ticket
  })
  createHomeTab()
  const others = new Set(getTabsSnapshot().map(({ id }) => id))
  // Each restore can leave a copy in a tab beside this one.
  cleanups.push(async () => {
    for (const { id } of getTabsSnapshot()) if (!others.has(id)) await closeTab(id, 'discard')
  })
  // A case that fails must not leave the opening waiting: it would show the next cases' pages.
  cleanups.push(() => held.resolve(undefined))
  const opened = presented(
    openCloudShareLink({ shareId: crypto.randomUUID(), server: ORIGIN, secret: 'secret' })
  )
  await joining.promise
  const tab = getTabsSnapshot().find(({ id }) => !others.has(id))
  if (!tab) throw new Error('Expected the link to open a tab')
  const { store } = tab
  const card = topLayer(store.graph, 'Cover', 'Card').id
  const shown = () => getNodeOrThrow(store.graph, card)
  return {
    rename: (name: string) => store.updateNodeWithUndo(card, { name }),
    shown,
    /** Lets the room Grace waits for answer. */
    async answer() {
      held.resolve(undefined)
      await opened
      await presented(until(() => shown().width === 240 + epoch))
      await settle()
    },
    /** Restores the design, and waits until Grace's tab asks for the next room's ticket. */
    async restore() {
      held = createDeferred<undefined>()
      joining = createDeferred<undefined>()
      transportAsks = true
      epoch++
      await relays[epoch - 1].close()
      await joining.promise
    }
  }
}

test('a design opened by link takes no edits until its room answers, and none after a restore', async () => {
  const { rename, shown, answer, restore } = await graceFollowsLink(1)
  expect(() => rename('Lost')).toThrow(PAUSED)
  await answer()
  rename('Mine')
  expect(shown().name).toBe('Mine')

  await restore()
  expect(() => rename('Lost')).toThrow(PAUSED)
  await answer()
  rename('Theirs')
  expect(shown().name).toBe('Theirs')
})

test('each restore of a design opened by link leaves behind what was edited before it', async () => {
  const { rename, shown, answer, restore } = await graceFollowsLink(2)
  await answer()
  for (const width of [241, 242]) {
    rename(`Before the restore to ${width}`)
    await settle()
    await restore()
    await answer()
    expect(shown()).toMatchObject({ name: 'Card', width })
  }
})

/** Grace alone in a design she opened by its link, with an edit of hers no version holds. */
async function graceEditsAlone() {
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const graph = await figModule.parseFigFile(Uint8Array.from(file).buffer, { populate: 'all' })
  graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 300 })
  const approved = await figModule.exportFigFile(graph)
  // Nobody else is in either room, so each takes the document of the first tab that joins it.
  const relays = [await startRelay(), await startRelay()]
  let newest = { file, epoch: 0 }
  let refusal: number | null = null
  serveLink(
    documentId,
    () => newest,
    'edit',
    async () =>
      refusal ?? relays[newest.epoch].tickets(documentId, 'Grace', 'edit', 'guest', newest.epoch)()
  )
  createHomeTab()
  const others = new Set(getTabsSnapshot().map(({ id }) => id))
  const opened = () => getTabsSnapshot().filter(({ id }) => !others.has(id))
  cleanups.push(async () => {
    for (const { id } of opened()) await closeTab(id, 'discard')
  })
  await presented(
    openCloudShareLink({ shareId: crypto.randomUUID(), server: ORIGIN, secret: 'secret' })
  )
  const [{ store }] = opened()
  await until(() => roomForStore(store)?.settled.value === true)
  store.updateNodeWithUndo(topLayer(store.graph, 'Cover', 'Badge').id, { name: 'Mine' })
  await settle()
  return {
    store,
    opened,
    /** Has the server refuse whoever asks for the room, until it is called with null. */
    refuse(status: number | null) {
      refusal = status
    },
    /** Restores the design to its approved version, in a room of its own. */
    restore() {
      newest = { file: approved, epoch: 1 }
      relays[0].startOver(documentId)
    },
    movesOn: () =>
      presented(
        until(
          () =>
            roomForStore(store)?.settled.value === true &&
            topLayer(store.graph, 'Cover', 'Card').width === 300
        )
      )
  }
}

test('a design opened by link shows its newer version before it joins that version’s room', async () => {
  const { store, opened, restore, movesOn } = await graceEditsAlone()
  restore()
  await movesOn()
  expect(pagesOf(store.graph).Cover).toEqual(['Card 300x40', 'Badge 40x40'])
  // A link gives no place to save, so what only this tab had is in an unsaved tab beside it.
  const [, beside, ...more] = opened()
  expect(more).toHaveLength(0)
  expect(pagesOf(beside.store.graph).Cover).toEqual(['Card 40x40', 'Mine 40x40'])
  expect(beside.store.hasUnsavedChanges()).toBe(true)
  expect(toast.toasts.value).toHaveLength(1)
})

test('a design opened by link moves on once the server answers again, with nothing lost', async () => {
  const { store, opened, refuse, restore, movesOn } = await graceEditsAlone()
  refuse(503)
  restore()
  await presented(until(() => !resolveEditorProfile(store.state).edits))
  expect(pagesOf(store.graph).Cover).toEqual(['Card 40x40', 'Mine 40x40'])
  // Closing the tab meanwhile asks first.
  expect(store.hasUnsavedChanges()).toBe(true)

  refuse(null)
  await movesOn()
  expect(resolveEditorProfile(store.state).edits).toBe(true)
  expect(store.hasUnsavedChanges()).toBe(false)
  expect(opened().map((tab) => pagesOf(tab.store.graph).Cover)).toEqual([
    ['Card 300x40', 'Badge 40x40'],
    ['Card 40x40', 'Mine 40x40']
  ])
})

test('a design whose link stops working leaves what was changed in an unsaved tab', async () => {
  const { store, opened, refuse, restore } = await graceEditsAlone()
  refuse(403)
  restore()
  await presented(until(() => opened().length === 2))
  const [, beside] = opened()
  expect(pagesOf(beside.store.graph).Cover).toEqual(['Card 40x40', 'Mine 40x40'])
  await until(() => !resolveEditorProfile(store.state).edits)
})

test('a link made before its design was restored opens the design with one download', async () => {
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const relay = await startRelay()
  const asked = serveLink(
    documentId,
    () => ({ file, epoch: 1 }),
    'edit',
    relay.tickets(documentId, 'Grace', 'edit', 'guest', 1)
  )
  createHomeTab()
  const others = new Set(getTabsSnapshot().map(({ id }) => id))
  await presented(
    openCloudShareLink({ shareId: crypto.randomUUID(), server: ORIGIN, secret: 'secret' })
  )
  const tab = getTabsSnapshot().find(({ id }) => !others.has(id))
  if (!tab) throw new Error('Expected the link to open a tab')
  cleanups.push(() => closeTab(tab.id, 'discard'))
  await until(() => roomForStore(tab.store)?.settled.value === true)
  expect(asked.filter((path) => path === '/file')).toHaveLength(1)
})

test('someone who may only view a design by its link can’t edit it after a restore, however slow the ticket', async () => {
  const { rename, shown, answer, restore } = await graceFollowsLink(1, 'view')
  await answer()
  await restore()
  const slowDown = rushClock()
  // The clock ticks four times a second, a second of the room's time each: more than its ten.
  await new Promise((resolve) => {
    setTimeout(resolve, 3 * SECOND_MS)
  })
  slowDown()
  expect(() => rename('Lost')).toThrow(PAUSED)
  await answer()
  expect(() => rename('Lost')).toThrow(ReadOnlyDocumentError)
  expect(shown().name).toBe('Card')
})
