/**
 * A Cloud server that keeps one design, its revisions and whatever else is saved to its workspace,
 * for tests of windows left open while the design moves on to another version.
 */
import * as v from 'valibot'

import { cloudChecksum } from '@open-pencil/cloud/client'
import {
  commitUploadSchema,
  createDocumentSchema,
  createUploadSchema,
  saveDocumentVersionSchema,
  type DocumentPermission,
  type WorkspaceRole
} from '@open-pencil/cloud/contract'
import { parseFigFile } from '@open-pencil/core/io/formats/fig'

import type { EditorStore } from '@/app/editor/session'
import {
  closeTab,
  createTab,
  getTabForStore,
  openStorageDocumentInNewTab,
  reloadStorageDocumentInTab
} from '@/app/tabs'

import { settle as presented } from '#tests/helpers/automation/handlers'
import { cleanups, startRelay, until, type Relay } from '#tests/helpers/collab/cloud'
import { ORIGIN, refused, signInToCloud, type CloudTabServer } from '#tests/helpers/collab/open-tab'
import { pagesOf } from '#tests/helpers/collab/two-pages'

interface StoredDocument {
  name: string
  current: string | null
  files: Map<string, Uint8Array>
}

/** Each page of a stored file, with its layers. */
const layersOf = async (file: Uint8Array) =>
  pagesOf(await parseFigFile(Uint8Array.from(file).buffer, { populate: 'all' }))

const LATER = new Date(Date.now() + 3_600_000).toISOString()

export async function serveDesign(
  file: Uint8Array,
  {
    name = 'Design',
    role = 'editor',
    permission = 'edit'
  }: { name?: string; role?: WorkspaceRole; permission?: DocumentPermission } = {}
) {
  const documentId = crypto.randomUUID()
  const workspaceId = crypto.randomUUID()
  const versionId = crypto.randomUUID()
  const documents = new Map<string, StoredDocument>()
  const uploads = new Map<string, { documentId: string; base: string | null; file?: Uint8Array }>()
  /** Each epoch's own relay, so closing one is a connection lost. */
  const relays: Relay[] = [await startRelay()]
  let epoch = 0
  const requests: string[] = []
  /** What the version a person restores from the history holds. */
  let restorable: Uint8Array | null = null
  let refusesUploads = false
  let refusesDownloads = false
  let refusesTickets = false
  /** Whoever is at the windows, in every ticket, and what they may do now; null for nothing. */
  const graceId = crypto.randomUUID()
  let access: DocumentPermission | null = permission

  function save(id: string, bytes: Uint8Array): string {
    const document = documents.get(id) ?? { name, current: null, files: new Map() }
    const revisionId = crypto.randomUUID()
    document.files.set(revisionId, bytes)
    document.current = revisionId
    documents.set(id, document)
    return revisionId
  }
  save(documentId, file)

  function summary(id: string) {
    const document = documents.get(id)
    if (!document) throw new Error(`The server has no document ${id}`)
    const now = new Date().toISOString()
    return {
      id,
      workspaceId,
      name: document.name,
      currentRevisionId: document.current,
      version: document.files.size,
      createdAt: now,
      updatedAt: now
    }
  }

  async function download(id: string) {
    if (refusesDownloads) return refused(503, 'unavailable')
    const document = documents.get(id)
    const bytes = document?.current && document.files.get(document.current)
    if (!document?.current || !bytes) return refused(404, 'not_found')
    return Response.json({
      document: {
        document: summary(id),
        revisionId: document.current,
        byteSize: bytes.byteLength,
        checksum: await cloudChecksum(bytes),
        contentType: 'application/octet-stream',
        download: {
          url: `${ORIGIN}/files/${id}/${document.current}`,
          method: 'GET',
          headers: {},
          expiresAt: LATER
        },
        images: [],
        roomEpoch: id === documentId ? epoch : 0
      }
    })
  }

  /** Moves the design to a room of its own holding `bytes`, as restoring a version does. */
  function restore(bytes: Uint8Array) {
    save(documentId, bytes)
    relays[epoch]?.startOver(documentId)
    epoch++
  }

  async function ticket(id: string, may: DocumentPermission) {
    while (relays.length <= epoch) relays.push(await startRelay())
    const relay = relays[epoch]
    if (!relay) throw new Error(`No relay runs for epoch ${epoch}`)
    const issued = await relay.tickets(id, 'Grace', may, 'user', epoch, { id: graceId })()
    return { ...issued, revisionId: documents.get(id)?.current ?? null }
  }

  type Answer = (request: Request, id: string, last: string) => Promise<Response> | Response

  const routes: Record<string, Answer> = {
    'GET files': (_, id, revisionId) => {
      const bytes = documents.get(id)?.files.get(revisionId)
      return bytes ? new Response(Uint8Array.from(bytes)) : refused(404, 'not_found')
    },
    'PUT objects': async (request, id) => {
      const upload = uploads.get(id)
      if (upload) upload.file = new Uint8Array(await request.arrayBuffer())
      return new Response(null, { headers: { etag: id } })
    },
    'GET workspaces': () => {
      const now = new Date().toISOString()
      const workspace = { id: workspaceId, name: 'Look', slug: 'look', role }
      return Response.json({ workspaces: [{ ...workspace, createdAt: now, updatedAt: now }] })
    },
    'GET workspaces documents': () =>
      Response.json({ documents: [...documents.keys()].map(summary) }),
    'POST workspaces documents': async (request) => {
      if (role === 'viewer') return refused(403, 'forbidden')
      const created = v.parse(createDocumentSchema, await request.json())
      const id = created.id ?? crypto.randomUUID()
      documents.set(id, { name: created.name, current: null, files: new Map() })
      return Response.json({ document: summary(id) }, { status: 201 })
    },
    'GET documents': (_, id) => download(id),
    'POST documents collaboration-ticket': async (_, id) => {
      if (refusesTickets) return refused(503, 'unavailable')
      if (!access) return refused(404, 'not_found')
      return Response.json({ ticket: await ticket(id, access) })
    },
    'POST documents versions': async (request, id, last) => {
      if (last === 'versions') {
        const { name } = v.parse(saveDocumentVersionSchema, await request.json())
        const version = {
          id: crypto.randomUUID(),
          revisionId: documents.get(id)?.current,
          kind: 'named',
          name,
          description: null,
          createdAt: new Date().toISOString(),
          createdBy: { id: 'grace', name: 'Grace' },
          restoredFromVersionId: null,
          current: true
        }
        return Response.json({ version }, { status: 201 })
      }
      if (!restorable) return refused(404, 'not_found')
      if (last === 'restore') {
        restore(restorable)
        const version = {
          id: crypto.randomUUID(),
          revisionId: documents.get(id)?.current,
          kind: 'named',
          name: null,
          description: null,
          createdAt: new Date().toISOString(),
          createdBy: { id: 'grace', name: 'Grace' },
          restoredFromVersionId: versionId,
          current: true
        }
        return Response.json({ document: summary(id), version })
      }
      const copy = crypto.randomUUID()
      save(copy, restorable)
      return Response.json({ document: summary(copy) }, { status: 201 })
    },
    'POST documents images': (_, _id, last) =>
      last === 'commit'
        ? new Response(null, { status: 204 })
        : Response.json({ uploads: [] }, { status: 201 }),
    'POST documents uploads': async (request, id) => {
      const mayEdit = id !== documentId || access === 'edit'
      if (refusesUploads || !mayEdit) return refused(403, 'forbidden')
      const { baseRevisionId } = v.parse(createUploadSchema, await request.json())
      const uploadId = crypto.randomUUID()
      uploads.set(uploadId, { documentId: id, base: baseRevisionId })
      const url = `${ORIGIN}/objects/${uploadId}`
      const upload = { kind: 'single', url, method: 'PUT', headers: {}, expiresAt: LATER }
      return Response.json({ id: uploadId, upload }, { status: 201 })
    },
    'POST uploads commit': async (request, id) => {
      const upload = uploads.get(id)
      const document = upload && documents.get(upload.documentId)
      if (!upload?.file || !document) return refused(404, 'not_found')
      if (upload.base !== document.current) return refused(409, 'revision_conflict')
      const { name: saved } = v.parse(commitUploadSchema, await request.json())
      document.name = saved ?? document.name
      save(upload.documentId, upload.file)
      return Response.json({ document: summary(upload.documentId) })
    }
  }

  const server: CloudTabServer = {
    userId: 'grace',
    ticket: () => ticket(documentId, permission),
    async answer(request, pathname) {
      const parts = pathname.replace('/api/', '/').split('/').slice(1)
      const [root = '', id = '', action = ''] = parts
      requests.push(`${request.method} ${pathname}`)
      const route = root === 'files' ? [root] : [root, action]
      return routes[[request.method, ...route].join(' ').trim()]?.(request, id, parts.at(-1) ?? '')
    }
  }

  const { place, local, refreshAccount } = await signInToCloud(
    file,
    documentId,
    server,
    workspaceId
  )
  const binding = { ...place, documentId }
  const windows: EditorStore[] = []

  function track(store: EditorStore) {
    windows.push(store)
    cleanups.push(async () => {
      const tab = getTabForStore(store)
      if (tab) await closeTab(tab.id, 'discard')
    })
    return store
  }

  return {
    documentId,
    versionId,
    server,
    local,
    requests,
    refreshAccount,
    restore,
    /** The relay the design's room is on, for others to join it. */
    relay() {
      const relay = relays[epoch]
      if (!relay) throw new Error(`No relay runs for epoch ${epoch}`)
      return relay
    },
    /** Changes what the person at the windows may do with the design, null for nothing. */
    async changeAccess(to: DocumentPermission | null) {
      access = to
      await relays[epoch]?.changeAccess(documentId, { userId: graceId }, to)
    },
    /** Lets a person restore the version `bytes` from the design's history. */
    offerVersion(bytes: Uint8Array) {
      restorable = bytes
    },
    /** The server takes no new file from now on, as once the workspace is full. */
    refuseUploads() {
      refusesUploads = true
    },
    /** Whether the server fails to give out files, as while its storage is down. */
    refuseDownloads(refuses: boolean) {
      refusesDownloads = refuses
    },
    /** Whether the server fails to let windows into the design's room. */
    refuseTickets(refuses: boolean) {
      refusesTickets = refuses
    },
    rename(to: string) {
      const document = documents.get(documentId)
      if (document) document.name = to
    },
    /** Someone else saves `bytes` as the design's newest version, in the room it is in. */
    saveElsewhere: (bytes: Uint8Array) => save(documentId, bytes),
    /** The network goes: nothing reaches the server, and the design's room is gone. */
    async disconnect() {
      server.reachable = false
      await relays[epoch]?.close()
    },
    /** The design's relay runs again after `disconnect`, with the room as it had saved it. */
    async restartRelay() {
      relays[epoch] = await startRelay(relays[epoch]?.rooms)
    },
    async reconnect() {
      server.reachable = true
      await refreshAccount()
    },
    async signOut() {
      server.userId = null
      await refreshAccount().catch(() => undefined)
    },
    async signIn() {
      server.userId = 'grace'
      await refreshAccount()
    },
    /** Opens the design from Home, as a person does. */
    async open() {
      const document = documents.get(documentId)
      return track(
        await presented(
          openStorageDocumentInNewTab(
            {
              id: documentId,
              name: document?.name ?? name,
              updatedAt: new Date().toISOString(),
              revision: server.reachable === false ? undefined : document?.current
            },
            place
          )
        )
      )
    },
    /** Another window of this browser on the design: the two share the device's copy. */
    async openAnother() {
      const { store } = createTab()
      store.setStorageDocumentSource(binding, documents.get(documentId)?.name ?? name)
      await presented(reloadStorageDocumentInTab(store))
      return track(store)
    },
    /** Closes `store`'s window as a reload does, keeping what it saved on the device. */
    async close(store: EditorStore) {
      const tab = getTabForStore(store)
      if (tab) await closeTab(tab.id, 'discard')
    },
    /** What the server keeps now: each document's name and its layers. */
    async kept() {
      return Promise.all(
        [...documents].map(async ([id, { name: kept, current, files }]) => {
          const bytes = current && files.get(current)
          const pages = bytes ? await layersOf(bytes) : null
          return { id, name: kept, pages, original: id === documentId }
        })
      )
    },
    /** The layers of every version of the design the server ever kept, oldest first. */
    async history() {
      const files = [...(documents.get(documentId)?.files.values() ?? [])]
      return Promise.all(files.map(layersOf))
    },
    /** The copies on this device, uploaded or not: each one's name and its layers. */
    async deviceCopies() {
      const copies = (await local.listMetas()).filter(({ id }) => id !== documentId)
      return Promise.all(
        copies.map(async (meta) => {
          const bytes = await local.readFig(meta.id)
          return { name: meta.name, pages: bytes && (await layersOf(bytes)) }
        })
      )
    },
    /** The layers of the design's cover in this device's own copy. */
    async copyLayers() {
      const bytes = await local.readFig(documentId)
      return bytes && (await layersOf(bytes)).Cover
    }
  }
}

/** Waits for `condition` while each window that has a page to show shows it. */
export const shows = (condition: () => boolean) => presented(until(condition))
