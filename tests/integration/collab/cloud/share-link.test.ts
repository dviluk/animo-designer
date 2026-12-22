import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { ReadOnlyDocumentError } from '@open-pencil/core'
import * as figModule from '@open-pencil/core/io/formats/fig'
import { createDeferred } from '@open-pencil/std/async'
import { SECOND_MS } from '@open-pencil/std/timing'
import { getNodeOrThrow } from '@open-pencil/test-support/assert'
import { fetchStub } from '@open-pencil/test-support/fetch'

import { openCloudShareLink } from '@/app/cloud/sharing/link'
import { closeTab, createHomeTab, getTabsSnapshot } from '@/app/tabs'

import {
  settle as presented,
  useAutomationHandlerGlobals
} from '#tests/helpers/automation/handlers'
import { cloudDiscoveryFixture } from '#tests/helpers/cloud/discovery'
import { cleanups, runCleanups, startRelay, until } from '#tests/helpers/collab/cloud'
import { settle, topLayer } from '#tests/helpers/collab/component-tabs'
import { rushClock, storedRevision } from '#tests/helpers/collab/open-tab'
import { adaEdits, storedDesign } from '#tests/helpers/collab/two-pages'

useAutomationHandlerGlobals()

const ORIGIN = 'https://share-link.example.com'
const PAUSED = /edits are paused/

/** Answers a link's server with `file` and the tickets `ticket` gives out. */
async function serveLink(
  documentId: string,
  file: Uint8Array,
  permission: 'edit' | 'view',
  ticket: () => Promise<CollaborationTicket>
) {
  const shared = {
    resolution: {
      documentId,
      permission,
      linkPermission: permission,
      principal: { kind: 'guest', guestId: 'grace', name: 'Grace' },
      roomEpoch: 0
    },
    document: await storedRevision(documentId, file, `${ORIGIN}/file`)
  }
  const requests = spyOn(globalThis, 'fetch').mockImplementation(
    fetchStub(async (input) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      if (pathname === '/.well-known/openpencil') {
        return Response.json(cloudDiscoveryFixture(ORIGIN))
      }
      if (pathname === '/file') return new Response(Uint8Array.from(file))
      if (pathname.endsWith('/document')) return Response.json(shared)
      if (pathname.endsWith('/collaboration-ticket')) {
        return Response.json({ ticket: await ticket() })
      }
      return Response.json({ error: { code: 'not_found' } }, { status: 404 })
    })
  )
  cleanups.push(() => requests.mockRestore())
}

beforeEach(() => {
  // The app reads a file in a worker, which this test has none of.
  spyOn(figModule, 'readFigFile').mockImplementation(async (opened: File) =>
    figModule.parseFigFile(await opened.arrayBuffer(), { populate: 'all' })
  )
})
afterEach(runCleanups)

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
  let asked = 0
  let held = createDeferred<undefined>()
  await serveLink(documentId, file, permission, async () => {
    asked++
    const ticket = await relays[epoch].tickets(documentId, 'Grace', permission, 'guest', epoch)()
    // The room's own transport learns of a restore at once; a join waits.
    if (asked % 2 === 1) await held.promise
    return ticket
  })
  createHomeTab()
  const others = new Set(getTabsSnapshot().map(({ id }) => id))
  // A case that fails must not leave the opening waiting: it would show the next cases' pages.
  cleanups.push(() => held.resolve(undefined))
  const opened = presented(
    openCloudShareLink({ shareId: crypto.randomUUID(), server: ORIGIN, secret: 'secret' })
  )
  await until(() => asked === 1)
  const tab = getTabsSnapshot().find(({ id }) => !others.has(id))
  if (!tab) throw new Error('Expected the link to open a tab')
  cleanups.push(() => closeTab(tab.id, 'discard'))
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
      await until(() => shown().width === 240 + epoch)
      await settle()
    },
    /** Restores the design, and waits until Grace's tab asks for the next room's ticket. */
    async restore() {
      held = createDeferred<undefined>()
      epoch++
      await relays[epoch - 1].close()
      await until(() => asked === 1 + 2 * epoch)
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
