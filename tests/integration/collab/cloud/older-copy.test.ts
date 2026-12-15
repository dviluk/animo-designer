import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import * as Y from 'yjs'

import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { createEditorStore } from '@/app/editor/session'

import {
  cleanups,
  closeAfterTest,
  cloudRoomId,
  forgetSavedCopy,
  joinRoom,
  runCleanups,
  startRelay,
  until,
  type Relay
} from '#tests/helpers/collab/cloud'
import { save, settle, showPage, tabReading } from '#tests/helpers/collab/component-tabs'

afterEach(runCleanups)

/** QC with three frames, the second named `second`, and Parts with one, saved as a stored file. */
async function qcFile(second: string): Promise<Uint8Array> {
  await initCodec()
  const graph = new SceneGraph()
  const [qc] = graph.getPages()
  if (!qc) throw new Error('Expected a page')
  graph.updateNode(qc.id, { name: 'QC' })
  for (const name of ['A', second, 'C']) {
    graph.createNode('FRAME', qc.id, { name, width: 40, height: 40 })
  }
  const parts = graph.addPage('Parts')
  graph.createNode('FRAME', parts.id, { name: 'Part', width: 40, height: 40 })
  return exportFigFile(graph)
}

/** Each page of `graph` with the names of its top layers. */
function pagesOf(graph: SceneGraph): [string, string[]][] {
  return graph
    .getPages()
    .map((page) => [page.name, graph.getChildren(page.id).map((node) => node.name)])
}

const NEWER_PAGES = [
  ['QC', ['A', 'B approved', 'C']],
  ['Parts', ['Part']]
]

/** The document data entries the relay saved for a document's room at `epoch`. */
function savedDocumentEntries(relay: Relay, documentId: string, epoch: number): unknown[] {
  const saved = relay.rooms.get(`${documentId}:${epoch}`)
  if (!saved) return []
  const doc = new Y.Doc()
  if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot)
  for (const update of saved.updates) Y.applyUpdate(doc, update)
  return Object.values(doc.getMap('documentEntries').toJSON())
}

/**
 * Grace's tab keeps the design as it was when her connection ended. Meanwhile Ada, on another
 * device, saves a newer one and restores it, which moves the document to a new room, shows both its
 * pages there and leaves. Then Grace's tab, still on Parts where she left it, joins that room with
 * its older copy, and the room reaches it from the relay alone.
 */
async function olderTabInNewerRoom() {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const source = { providerId: 'cloud', profileId: 'server', containerId: 'workspace', documentId }
  const grace = createEditorStore(
    await parseFigFile(Uint8Array.from(await qcFile('B')).buffer, { populate: 'none' })
  )
  cleanups.push(() => grace.preparationController.dispose())
  grace.setStorageDocumentSource(source, 'QC · draft')
  await showPage(grace, 'Parts')
  const before = joinRoom(relay, grace, { documentId, name: 'Grace' })
  await until(() => before.session.roomHasDocument())
  await settle()
  before.stop()
  before.session.dispose()

  const ada = await tabReading('the reader worker', await qcFile('B approved'))
  ada.setStorageDocumentSource(source, 'QC · approved')
  const adaRoom = joinRoom(relay, ada, { documentId, name: 'Ada', epoch: 1 })
  await until(() => adaRoom.session.roomHasDocument())
  await showPage(ada, 'Parts')
  await settle()
  adaRoom.stop()
  adaRoom.session.dispose()
  await settle()
  await forgetSavedCopy(cloudRoomId(documentId, 1))

  const marked: number[] = []
  const markDocumentChanged = grace.markDocumentChanged
  grace.markDocumentChanged = () => {
    marked.push(marked.length)
    markDocumentChanged()
  }
  // The tab has no storage to save to; a save it starts is counted by `marked` and `tabUnsaved`.
  grace.saveFigFile = async () => true
  const room = joinRoom(relay, grace, { documentId, name: 'Grace', epoch: 1 })
  closeAfterTest(room)
  await until(() => room.session.hasDocument.value && grace.state.autosaveEnabled)
  await settle()
  const gracesEdits = () => room.session.saves.counts().get(String(room.session.clientId)) ?? 0
  return { relay, documentId, grace, room, marked, gracesEdits }
}

describe('Cloud document rooms, a tab that kept an older design', () => {
  test('it shows the newer design the room holds, counts no edit, and leaves nothing to save while it saves for the room', async () => {
    const { grace, room, marked, gracesEdits } = await olderTabInNewerRoom()

    expect({
      pages: pagesOf(grace.graph),
      name: grace.state.documentName,
      gracesEdits: gracesEdits(),
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length,
      tabUnsaved: grace.hasUnsavedChanges()
    }).toEqual({
      pages: NEWER_PAGES,
      name: 'QC · approved',
      gracesEdits: 0,
      roomUnsaved: false,
      markedChanged: 0,
      tabUnsaved: false
    })
  })

  test('its save holds the pages the room holds, never its own older copies of them beside them', async () => {
    const { grace } = await olderTabInNewerRoom()

    expect(pagesOf(await save(grace))).toEqual(NEWER_PAGES)
  })

  test('an edit it makes there still counts and is marked changed', async () => {
    const { grace, room, marked, gracesEdits } = await olderTabInNewerRoom()
    const [qc] = grace.graph.getPages()
    const a = qc && grace.graph.getChildren(qc.id).find((node) => node.name === 'A')
    if (!a) throw new Error('Expected A')
    grace.graph.updateNode(a.id, { name: 'A edited' })
    await settle()

    expect({
      gracesEdits: gracesEdits() > 0,
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length > 0,
      tabUnsaved: grace.hasUnsavedChanges()
    }).toEqual({ gracesEdits: true, roomUnsaved: true, markedChanged: true, tabUnsaved: true })
  })

  test('a change it makes to the document’s data reaches the room and counts', async () => {
    const { relay, documentId, grace, room, gracesEdits } = await olderTabInNewerRoom()
    const status = { pluginId: 'review', key: 'status', value: 'ready' }
    grace.graph.updateNode(grace.graph.rootId, { pluginData: [status] })
    await until(() => savedDocumentEntries(relay, documentId, 1).length > 0)
    await settle()

    expect({
      saved: savedDocumentEntries(relay, documentId, 1),
      gracesEdits: gracesEdits() > 0,
      roomUnsaved: room.session.saves.unsaved()
    }).toEqual({
      saved: [{ pluginId: 'review', key: 'status', values: ['ready'] }],
      gracesEdits: true,
      roomUnsaved: true
    })
  })
})
