import { spyOn } from 'bun:test'

import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { fetchStub } from '@open-pencil/test-support/fetch'

import { addCloudServer, removeCloudServer } from '@/app/cloud/servers/store'
import { refreshCloudConnection } from '@/app/cloud/sessions/connection'
import { CLOUD_STORAGE_PROVIDER_ID } from '@/app/cloud/sessions/token'
import { createMemoryLocalCanvasStore } from '@/app/storage/local-store'
import { resetLocalCanvasStoreForTests } from '@/app/storage/local-store/store'
import { createMemoryOutbox, resetOutboxForTests } from '@/app/storage/sync'
import { closeTab, createTab } from '@/app/tabs'

import { cloudDiscoveryFixture } from '#tests/helpers/cloud/discovery'
import { cleanups } from '#tests/helpers/collab/cloud'
import { tabReading } from '#tests/helpers/collab/component-tabs'

const ORIGIN = 'https://cloud-tab.example.com'

const refused = (status: number, code: string) => Response.json({ error: { code } }, { status })

/** What the tab's Cloud server answers; a test may change it while the tab is open. */
export interface CloudTabServer {
  /** The account signed in. */
  userId: string
  /** The ticket for the document's room, or a status to refuse it with. */
  ticket: () => Promise<CollaborationTicket | number>
  /** The stored document, asked for as a restore does. */
  download?: () => Promise<Response>
}

/**
 * Someone's tab of a stored Cloud document, signed in to its server and not in its room yet, which
 * `startCloudRoom` joins. `onServer: false` is a new design, whose first upload is still to come.
 */
export async function openCloudTab(
  file: Uint8Array,
  documentId: string,
  server: CloudTabServer,
  { onServer = true }: { onServer?: boolean } = {}
) {
  const requests = spyOn(globalThis, 'fetch').mockImplementation(
    fetchStub(async (input) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input))
      if (pathname === '/.well-known/openpencil') {
        return Response.json(cloudDiscoveryFixture(ORIGIN))
      }
      if (pathname === '/api/account/status') {
        const user = { userId: server.userId, email: 'grace@example.com', name: 'Grace' }
        return Response.json({ user, state: 'active' })
      }
      if (pathname === '/api/workspaces') return Response.json({ workspaces: [] })
      if (pathname === `/api/documents/${documentId}/collaboration-ticket`) {
        const ticket = await server.ticket()
        return typeof ticket === 'number'
          ? refused(ticket, ticket === 404 ? 'not_found' : 'forbidden')
          : Response.json({ ticket })
      }
      if (server.download && pathname.startsWith(`/api/documents/${documentId}`)) {
        return server.download()
      }
      return refused(404, 'not_found')
    })
  )
  resetOutboxForTests(createMemoryOutbox())
  const local = createMemoryLocalCanvasStore()
  resetLocalCanvasStoreForTests(local)
  const connected = await addCloudServer({ kind: 'self-hosted', url: ORIGIN })
  await refreshCloudConnection(connected)
  const place = {
    providerId: CLOUD_STORAGE_PROVIDER_ID,
    profileId: connected.id,
    containerId: 'workspace'
  }
  await local.writeCanvas({
    ...place,
    id: documentId,
    name: 'Design',
    updatedAt: new Date().toISOString(),
    figBytes: file,
    remoteRevision: onServer ? crypto.randomUUID() : null
  })
  const store = await tabReading('this thread', file)
  store.setStorageDocumentSource({ ...place, documentId }, 'Design')
  const tab = createTab(store)
  cleanups.push(async () => {
    await closeTab(tab.id, 'discard')
    removeCloudServer(connected.id)
    resetOutboxForTests()
    resetLocalCanvasStoreForTests()
    requests.mockRestore()
  })
  return { store, tab, refreshAccount: () => refreshCloudConnection(connected) }
}
