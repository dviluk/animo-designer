import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import * as Y from 'yjs'

import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { accountRoomIdentity } from '@/app/cloud/rooms/identity'
import { cloudRoomPermissions, openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import { versionListRevision } from '@/app/cloud/versions/history'
import { useCollabIdentity } from '@/app/collab/identity'
import { openDocumentRoom, roomById, roomForStore } from '@/app/collab/rooms'
import { createEditorStore } from '@/app/editor/session'
import { createMemoryLocalCanvasStore, getLocalCanvasStore } from '@/app/storage/local-store'
import { resetLocalCanvasStoreForTests } from '@/app/storage/local-store/store'
import { createMemoryOutbox, resetOutboxForTests } from '@/app/storage/sync'

import {
  cleanups,
  closeAfterTest,
  cloudRoomId,
  forgetSavedCopy,
  heldJoin,
  joinRoom,
  openedCopies,
  openedTwice,
  openRoom,
  runCleanups,
  startRelay,
  until,
  type Relay
} from '#tests/helpers/collab/cloud'
import { pageNamed, settle, showPage, tabReading } from '#tests/helpers/collab/component-tabs'

afterEach(runCleanups)

describe('Cloud document rooms, identity', () => {
  test('a member is their account in the room, in every tab', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const [grace, again] = await openedTwice()
    // The account's name differs from this device's, so the assertions show which one a tab took.
    useCollabIdentity().setName('This device')
    cleanups.push(() => useCollabIdentity().setName(''))
    const account = { id: crypto.randomUUID(), name: 'Grace Hopper' }
    const open = (store: typeof grace) =>
      openRoom(relay, store, {
        documentId,
        name: 'Grace Hopper',
        identity: accountRoomIdentity(account)
      })
    const first = open(grace)
    const second = open(again)
    await until(() => first.session.peers.value.length > 0 && second.session.peers.value.length > 0)
    const own = (room: typeof first) => room.session.presence().get(room.session.clientId)?.user
    expect(own(first)).toMatchObject({ name: 'Grace Hopper' })
    expect(own(second)).toEqual(own(first))
    // Each tab sees the other as it presents itself; the name comes from the ticket, which the
    // server takes from the same account.
    const seen = (room: typeof first) =>
      room.session.peers.value.map((peer) => ({ name: peer.name, color: peer.color }))
    expect([own(second)]).toEqual(seen(first))
    expect([own(first)]).toEqual(seen(second))
  })
})

describe('Cloud document rooms, reopening', () => {
  test('a tab that opens the stored file shows the room’s layers, not the file’s copies', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const [grace] = await openedTwice()
    const first = openRoom(relay, grace, { documentId, name: 'Grace' })
    await until(() => first.session.roomHasDocument())
    const page = grace.graph.getPages()[0]
    if (!page) throw new Error('Expected a page')
    const dot = grace.graph.createNode('ELLIPSE', page.id, { name: 'Dot' })

    // The saver uploads the document; opening that file numbers its layers afresh.
    const saved = await exportFigFile(grace.graph)
    const reopened = createEditorStore(await parseFigFile(Uint8Array.from(saved).buffer))
    cleanups.push(() => reopened.preparationController.dispose())
    openRoom(relay, reopened, { documentId, name: 'Ada' })
    await until(() => reopened.graph.getNode(dot.id) !== undefined)
    const layers = (store: typeof grace) =>
      store.graph
        .getPages()
        .flatMap((candidate) => candidate.childIds)
        .map((id) => store.graph.getNode(id)?.name)
        .sort()
    expect(layers(reopened)).toEqual(layers(grace))
  })

  test('a tab left on a page only its file had moves to one of the room’s pages', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const [grace, earlier, reopened] = await openedCopies(3)
    if (!grace || !earlier || !reopened) throw new Error('Expected three tabs')
    const first = openRoom(relay, grace, { documentId, name: 'Grace' })
    await until(() => first.session.roomHasDocument())
    // An earlier visit leaves this device a saved copy of the room, which the next opens first.
    const visit = joinRoom(relay, earlier, { documentId, name: 'Ada' })
    await until(() => visit.session.hasDocument.value && visit.session.peers.value.length > 0)
    visit.stop()
    visit.session.dispose()

    await until(() => reopened.state.preparation === null)
    // A page the room never had, as the file's own copy of a page can be.
    const stray = reopened.graph.addPage('Stray')
    reopened.state.currentPageId = stray.id
    openRoom(relay, reopened, { documentId, name: 'Ada' })
    await until(() => reopened.graph.getNode(stray.id) === undefined)
    // One of the room's pages, which the tab that seeded the room has too.
    await until(() =>
      grace.graph.getPages().some((page) => page.id === reopened.state.currentPageId)
    )
    expect(reopened.graph.getNode(reopened.state.currentPageId)?.type).toBe('CANVAS')
  })
})

describe('Cloud document rooms, version history', () => {
  test('a tab reloads its history when the server says it changed', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const [grace] = await openedTwice()
    const room = openRoom(relay, grace, { documentId, name: 'Grace', permission: 'view' })
    let joined = false
    room.session.onSynced(() => {
      joined = true
    })
    await until(() => joined)
    const before = versionListRevision(grace)
    relay.announceVersions(documentId)
    await until(() => versionListRevision(grace) > before)

    // Stopping the room leaves the tab as it was before it joined.
    expect([grace.state.hostRestrictions.readOnly, cloudRoomPermissions.value.get(grace)]).toEqual([
      true,
      'view'
    ])
    room.stop()
    expect([grace.state.hostRestrictions.readOnly, cloudRoomPermissions.value.has(grace)]).toEqual([
      false,
      false
    ])
  })
})

describe('Cloud document rooms, another room first', () => {
  test('a tab already in another room moves to its document’s own room', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const [grace] = await openedTwice()
    // Shared into a room by hand while the document's own was still being asked for.
    const elsewhere = openDocumentRoom(
      grace,
      `cloud:${crypto.randomUUID()}:0`,
      relay.join(documentId, 'Grace', 'edit', 'user')
    )
    const room = openRoom(relay, grace, { documentId, name: 'Grace' })
    expect(room.session).not.toBe(elsewhere)
    expect(roomForStore(grace)?.roomId).toBe(`cloud:${documentId}:0`)
    expect(roomById(elsewhere.roomId)).toBeUndefined()
  })
})

describe('Cloud document rooms, opening', () => {
  test('a tab whose layers the room holds as they are gets no updates and stays saved', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const [grace, ada] = await openedTwice()
    const first = openRoom(relay, grace, { documentId, name: 'Grace' })
    await until(() => first.session.roomHasDocument())
    await until(() => ada.state.preparation === null)
    // The room replays every layer to a newcomer; layers that already read the same are no edit.
    const updated: string[] = []
    ada.onEditorEvent('node:updated', (id) => updated.push(id))
    const second = joinRoom(relay, ada, { documentId, name: 'Ada' })
    // The reply is applied before onSynced fires, so the check below sees the replay.
    let synced = false
    cleanups.push(
      second.session.onSynced(() => {
        synced = true
      })
    )
    closeAfterTest(second)
    await until(() => synced)
    expect(updated).toEqual([])
    expect(ada.hasUnsavedChanges()).toBe(false)
  })

  test('a stored document whose other pages load after its room holds it stays saved and uploads nothing', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    // The reader worker reads the first page only, as the app opens a stored document.
    const grace = await tabReading('the reader worker', await threePageFile())
    grace.setStorageDocumentSource(
      { providerId: 'cloud', profileId: 'server', containerId: 'workspace', documentId },
      'Drafts'
    )
    const marked: number[] = []
    const markDocumentChanged = grace.markDocumentChanged
    grace.markDocumentChanged = () => {
      marked.push(marked.length)
      markDocumentChanged()
    }
    const saved: number[] = []
    grace.saveFigFile = async () => {
      saved.push(saved.length)
      return true
    }
    const uploads: number[] = []
    const room = openRoom(relay, grace, {
      documentId,
      name: 'Grace',
      uploadNow: async () => {
        uploads.push(uploads.length)
        return true
      }
    })
    await until(() => room.session.roomHasDocument())
    await showPage(grace, 'Screens')
    await showPage(grace, 'More')
    await settle()

    expect(
      grace.graph.getChildren(pageNamed(grace.graph, 'More')).map((node) => node.name)
    ).toEqual(['Six', 'Seven'])
    expect({
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length,
      tabUnsaved: grace.hasUnsavedChanges(),
      saves: saved.length,
      uploads: uploads.length
    }).toEqual({ roomUnsaved: false, markedChanged: 0, tabUnsaved: false, saves: 0, uploads: 0 })
  })

  test('a stored document laid out again after its room holds it, as when its fonts arrive, stays saved and uploads nothing', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const grace = await tabReading('the reader worker', await threePageFile())
    grace.setStorageDocumentSource(
      { providerId: 'cloud', profileId: 'server', containerId: 'workspace', documentId },
      'Drafts'
    )
    const marked: number[] = []
    const markDocumentChanged = grace.markDocumentChanged
    grace.markDocumentChanged = () => {
      marked.push(marked.length)
      markDocumentChanged()
    }
    const uploads: number[] = []
    const room = openRoom(relay, grace, {
      documentId,
      name: 'Grace',
      uploadNow: async () => {
        uploads.push(uploads.length)
        return true
      }
    })
    await until(() => room.session.roomHasDocument())
    const [card] = grace.graph.getChildren(pageNamed(grace.graph, 'Cover'))
    if (!card) throw new Error('Expected the card')
    // The shape of a layout pass once fonts arrive (`editor/fonts/status.ts`): derived from the
    // document, published as layout.
    grace.graph.applyDerivedLayoutDuring(() =>
      grace.graph.withLayoutMutations(() => grace.graph.updateNode(card.id, { width: 44 }))
    )
    await settle()

    expect(grace.graph.getNode(card.id)?.width).toBe(44)
    expect({
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length,
      tabUnsaved: grace.hasUnsavedChanges(),
      uploads: uploads.length
    }).toEqual({ roomUnsaved: false, markedChanged: 0, tabUnsaved: false, uploads: 0 })
  })

  test('a stored document reopened while its room is on its way stays saved and uploads nothing', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const file = await threePageFile()
    // An earlier visit left the room every page; this device keeps no copy of it.
    const earlier = await tabReading('the reader worker', file)
    const visit = joinRoom(relay, earlier, { documentId, name: 'Grace' })
    await until(() => visit.session.roomHasDocument())
    await showPage(earlier, 'Screens')
    await showPage(earlier, 'More')
    await settle()
    await until(() => savedLayerNames(relay, documentId).includes('Seven'))
    visit.stop()
    visit.session.dispose()
    await forgetSavedCopy(cloudRoomId(documentId))

    const grace = await tabReading('the reader worker', file)
    grace.setStorageDocumentSource(
      { providerId: 'cloud', profileId: 'server', containerId: 'workspace', documentId },
      'Drafts'
    )
    const marked: number[] = []
    const markDocumentChanged = grace.markDocumentChanged
    grace.markDocumentChanged = () => {
      marked.push(marked.length)
      markDocumentChanged()
    }
    const uploads: number[] = []
    const held = heldJoin(relay.join(documentId, 'Grace', 'edit', 'user'))
    const room = openCloudDocumentRoom(grace, {
      roomId: cloudRoomId(documentId),
      transport: held.join,
      permission: 'edit',
      uploadNow: async () => {
        uploads.push(uploads.length)
        return true
      }
    })
    closeAfterTest(room)
    let synced = false
    cleanups.push(
      room.session.onSynced((peerId) => {
        if (peerId === 'server') synced = true
      })
    )
    // The reader loads the other pages before the room's root arrives, so they wait to join it.
    await showPage(grace, 'Screens')
    await showPage(grace, 'More')
    await settle()
    held.release()
    await until(() => synced && room.session.hasDocument.value)
    await settle()

    expect(
      grace.graph.getChildren(pageNamed(grace.graph, 'More')).map((node) => node.name)
    ).toEqual(['Six', 'Seven'])
    expect({
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length,
      tabUnsaved: grace.hasUnsavedChanges(),
      uploads: uploads.length
    }).toEqual({ roomUnsaved: false, markedChanged: 0, tabUnsaved: false, uploads: 0 })
  })

  test('an edit made in the same flush as the layers a page load brings counts, is marked changed and is written for upload', async () => {
    const outbox = createMemoryOutbox()
    const enqueue = outbox.enqueue
    const queued: string[] = []
    outbox.enqueue = (job) => {
      queued.push(`${job.type} ${job.canvasId}`)
      return enqueue(job)
    }
    resetOutboxForTests(outbox)
    resetLocalCanvasStoreForTests(createMemoryLocalCanvasStore())
    cleanups.push(() => {
      resetOutboxForTests()
      resetLocalCanvasStoreForTests()
    })
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const grace = await tabReading('the reader worker', await threePageFile())
    grace.setStorageDocumentSource(
      { providerId: 'cloud', profileId: 'server', containerId: 'workspace', documentId },
      'Drafts'
    )
    const marked: number[] = []
    const markDocumentChanged = grace.markDocumentChanged
    grace.markDocumentChanged = () => {
      marked.push(marked.length)
      markDocumentChanged()
    }
    const room = openRoom(relay, grace, { documentId, name: 'Grace', uploadNow: async () => true })
    await until(() => room.session.roomHasDocument())
    await settle()
    const before = { roomUnsaved: room.session.saves.unsaved(), markedChanged: marked.length }
    const [card] = grace.graph.getChildren(pageNamed(grace.graph, 'Cover'))
    if (!card) throw new Error('Expected the card')
    // The reader's own scope for a page's layers, then a person's edit, before the batch is written.
    grace.graph.applyImportedStateDuring(() =>
      grace.graph.createNode('FRAME', pageNamed(grace.graph, 'Screens'), { name: 'Four' })
    )
    grace.graph.updateNode(card.id, { name: 'Card edited' })
    await until(() => savedLayerNames(relay, documentId).includes('Card edited'))
    await settle()

    expect({
      before,
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length > 0,
      tabUnsaved: grace.hasUnsavedChanges(),
      saves: grace.state.autosaveEnabled
    }).toEqual({
      before: { roomUnsaved: false, markedChanged: 0 },
      roomUnsaved: true,
      markedChanged: true,
      tabUnsaved: true,
      saves: true
    })
    // The room keeps the edit until its checkpoint, a minute on; a room that stops keeping it hands
    // it to the tab, which writes it at once.
    room.stop()
    await until(() => !grace.hasUnsavedChanges())
    expect(new Set(queued)).toEqual(new Set([`putCanvas ${documentId}`]))
  })

  test('an edit made while the room is on its way, with pages loaded meanwhile, counts once the room arrives', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const file = await threePageFile()
    const earlier = await tabReading('the reader worker', file)
    const visit = joinRoom(relay, earlier, { documentId, name: 'Grace' })
    await until(() => visit.session.roomHasDocument())
    await showPage(earlier, 'Screens')
    await showPage(earlier, 'More')
    await settle()
    await until(() => savedLayerNames(relay, documentId).includes('Seven'))
    visit.stop()
    visit.session.dispose()
    await forgetSavedCopy(cloudRoomId(documentId))

    const grace = await tabReading('the reader worker', file)
    grace.setStorageDocumentSource(
      { providerId: 'cloud', profileId: 'server', containerId: 'workspace', documentId },
      'Drafts'
    )
    const marked: number[] = []
    const markDocumentChanged = grace.markDocumentChanged
    grace.markDocumentChanged = () => {
      marked.push(marked.length)
      markDocumentChanged()
    }
    const held = heldJoin(relay.join(documentId, 'Grace', 'edit', 'user'))
    const room = openCloudDocumentRoom(grace, {
      roomId: cloudRoomId(documentId),
      transport: held.join,
      permission: 'edit',
      uploadNow: async () => true
    })
    closeAfterTest(room)
    let synced = false
    cleanups.push(
      room.session.onSynced((peerId) => {
        if (peerId === 'server') synced = true
      })
    )
    await showPage(grace, 'Screens')
    await showPage(grace, 'More')
    await settle()
    const six = grace.graph
      .getChildren(pageNamed(grace.graph, 'More'))
      .find((node) => node.name === 'Six')
    if (!six) throw new Error('Expected Six')
    grace.graph.updateNode(six.id, { name: 'Six edited' })
    await settle()
    held.release()
    await until(() => synced && room.session.hasDocument.value)
    await until(() => savedLayerNames(relay, documentId).includes('Six edited'))
    await settle()

    // The tab writes what the room lacks a save of as soon as the room has answered.
    await until(() => !grace.hasUnsavedChanges())
    expect({
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length > 0,
      written: (await getLocalCanvasStore().getMeta(documentId))?.hasFig,
      saves: grace.state.autosaveEnabled
    }).toEqual({ roomUnsaved: true, markedChanged: true, written: true, saves: true })
  })
})

/** The names of the layers the relay saved for a document's room. */
function savedLayerNames(relay: Relay, documentId: string): string[] {
  const saved = relay.rooms.get(`${documentId}:0`)
  if (!saved) return []
  const doc = new Y.Doc()
  if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot)
  for (const update of saved.updates) Y.applyUpdate(doc, update)
  return [...doc.getMap<Y.Map<unknown>>('nodes').values()].map((node) => String(node.get('name')))
}

/** Cover with one card, Screens with three frames, and More with two, saved as a stored file. */
async function threePageFile(): Promise<Uint8Array> {
  await initCodec()
  const graph = new SceneGraph()
  const [cover] = graph.getPages()
  if (!cover) throw new Error('Expected a page')
  graph.updateNode(cover.id, { name: 'Cover' })
  graph.createNode('RECTANGLE', cover.id, { name: 'Card', width: 40, height: 40 })
  const screens = graph.addPage('Screens')
  for (const name of ['One', 'Two', 'Three']) {
    graph.createNode('FRAME', screens.id, { name, width: 40, height: 40 })
  }
  const more = graph.addPage('More')
  for (const name of ['Six', 'Seven'])
    graph.createNode('FRAME', more.id, { name, width: 40, height: 40 })
  return exportFigFile(graph)
}
