import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import { cloudChecksum } from '@open-pencil/cloud/client'
import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import * as figModule from '@open-pencil/core/io/formats/fig'
import { createDeferred } from '@open-pencil/std/async'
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
import { adaEdits, storedDesign } from '#tests/helpers/collab/two-pages'

useAutomationHandlerGlobals()

const ORIGIN = 'https://share-link.example.com'
const PAUSED = /edits are paused/

/** Answers a link's server with `file` and the tickets `ticket` gives out. */
async function serveLink(
  documentId: string,
  file: Uint8Array,
  ticket: () => Promise<CollaborationTicket>
) {
  const now = new Date().toISOString()
  const revisionId = crypto.randomUUID()
  const shared = {
    resolution: {
      documentId,
      permission: 'edit',
      linkPermission: 'edit',
      principal: { kind: 'guest', guestId: 'grace', name: 'Grace' },
      roomEpoch: 0
    },
    document: {
      document: {
        id: documentId,
        workspaceId: crypto.randomUUID(),
        name: 'Design',
        currentRevisionId: revisionId,
        version: 1,
        createdAt: now,
        updatedAt: now
      },
      revisionId,
      byteSize: file.byteLength,
      checksum: await cloudChecksum(file),
      contentType: 'application/octet-stream',
      download: { url: `${ORIGIN}/file`, method: 'GET', headers: {}, expiresAt: now },
      images: []
    }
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

test('a design opened by link takes no edits until its room answers, and none after a restore', async () => {
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  const relays = [await startRelay(), await startRelay()]
  for (const [epoch, relay] of relays.entries()) {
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
  await serveLink(documentId, file, async () => {
    asked++
    const ticket = await relays[epoch].tickets(documentId, 'Grace', 'edit', 'guest', epoch)()
    // The room's own transport learns of the restore at once; a join waits.
    if (epoch === 0 || asked > 2) await held.promise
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
  const rename = (name: string) => store.updateNodeWithUndo(card, { name })
  const shown = () => getNodeOrThrow(store.graph, card)
  expect(() => rename('Lost')).toThrow(PAUSED)

  held.resolve(undefined)
  await opened
  await until(() => shown().width === 240)
  await settle()
  rename('Mine')
  expect(shown().name).toBe('Mine')

  held = createDeferred<undefined>()
  epoch = 1
  await relays[0].close()
  await until(() => asked === 3)
  expect(() => rename('Lost')).toThrow(PAUSED)

  held.resolve(undefined)
  await until(() => shown().width === 241)
  await settle()
  rename('Theirs')
  expect(shown().name).toBe('Theirs')
})
