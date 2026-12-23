import { spyOn } from 'bun:test'

import { cloudChecksum } from '@open-pencil/cloud/client'
import type { CollaborationTicket } from '@open-pencil/cloud/contract'
import { SECOND_MS } from '@open-pencil/std/timing'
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

export const ORIGIN = 'https://cloud-tab.example.com'

export const refused = (status: number, code: string) =>
  Response.json({ error: { code } }, { status })

/** What the tab's Cloud server answers; a test may change it while the tab is open. */
export interface CloudTabServer {
  /** The account signed in; null for none. */
  userId: string | null
  /** False while nothing reaches the server. */
  reachable?: boolean
  /** The ticket for the document's room, or a status to refuse it with. */
  ticket: () => Promise<CollaborationTicket | number>
  /** The stored document, asked for as a restore does; the tab's own file unless given. */
  download?: () => Promise<Response>
  /** Answers a request before the helper does, or leaves it to the helper with nothing. */
  answer?: (request: Request, pathname: string) => Promise<Response | undefined>
}

/** What a server says of a document's stored revision, its file to be read from `url`. */
export async function storedRevision(documentId: string, file: Uint8Array, url: string) {
  const now = new Date().toISOString()
  const revisionId = crypto.randomUUID()
  return {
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
    download: { url, method: 'GET', headers: {}, expiresAt: now },
    images: []
  }
}

/**
 * The app on a device that keeps nothing yet, signed in to the server of the stored document
 * `file`. Returns where the server's documents are, and the device's copies of them.
 */
export async function signInToCloud(
  file: Uint8Array,
  documentId: string,
  server: CloudTabServer,
  containerId = 'workspace'
) {
  const requests = spyOn(globalThis, 'fetch').mockImplementation(
    fetchStub(async (input, init) => {
      if (server.reachable === false) throw new TypeError('Failed to fetch')
      const request = input instanceof Request ? input : new Request(String(input), init)
      const { pathname } = new URL(request.url)
      const answer = await server.answer?.(request, pathname)
      if (answer) return answer
      if (pathname === '/.well-known/openpencil') {
        return Response.json(cloudDiscoveryFixture(ORIGIN))
      }
      if (pathname === '/file') return new Response(Uint8Array.from(file))
      if (pathname === '/api/account/status') {
        if (server.userId === null) return refused(401, 'unauthorized')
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
      if (pathname === `/api/documents/${documentId}`) {
        const document = await storedRevision(documentId, file, `${ORIGIN}/file`)
        return Response.json({ document })
      }
      return refused(404, 'not_found')
    })
  )
  resetOutboxForTests(createMemoryOutbox())
  const local = createMemoryLocalCanvasStore()
  resetLocalCanvasStoreForTests(local)
  const connected = await addCloudServer({ kind: 'self-hosted', url: ORIGIN })
  await refreshCloudConnection(connected)
  cleanups.push(() => {
    removeCloudServer(connected.id)
    resetOutboxForTests()
    resetLocalCanvasStoreForTests()
    requests.mockRestore()
  })
  const place = {
    providerId: CLOUD_STORAGE_PROVIDER_ID,
    profileId: connected.id,
    containerId
  }
  return { place, local, refreshAccount: () => refreshCloudConnection(connected) }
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
  const { place, local, refreshAccount } = await signInToCloud(file, documentId, server)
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
  cleanups.push(() => closeTab(tab.id, 'discard'))
  return { store, tab, refreshAccount }
}

/** Makes a room's time pass in a moment, until the returned function is called. */
export function rushClock() {
  const now = performance.now.bind(performance)
  let ahead = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => {
    ahead += SECOND_MS
    return now() + ahead
  })
  cleanups.push(() => clock.mockRestore())
  return () => clock.mockRestore()
}
