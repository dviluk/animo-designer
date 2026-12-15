import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { createEditorStore } from '@/app/editor/session'

import {
  cleanups,
  closeAfterTest,
  joinRoom,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import { settle, showPage, tabReading } from '#tests/helpers/collab/component-tabs'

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

/**
 * Grace's tab keeps the design as it was when her connection ended. Meanwhile Ada saves a newer one
 * and restores it, which moves the document to a new room, and Ada's tab shows both its pages
 * there. Then Grace's tab, still on Parts where she left it, joins that room with its older copy.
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
  closeAfterTest(adaRoom)
  await until(() => adaRoom.session.roomHasDocument())
  await showPage(ada, 'Parts')
  await settle()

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
  const room = joinRoom(relay, grace, {
    documentId,
    name: 'Grace',
    epoch: 1,
    uploadNow: async () => {
      uploads.push(uploads.length)
      return true
    }
  })
  closeAfterTest(room)
  await until(() => room.session.hasDocument.value && room.session.peers.value.length > 0)
  await settle()
  return { grace, adaRoom, room, marked, saved, uploads }
}

/** Ada leaves, so Grace's tab is the one that saves the room's document. */
async function adaLeaves({ grace, adaRoom }: Awaited<ReturnType<typeof olderTabInNewerRoom>>) {
  adaRoom.stop()
  adaRoom.session.dispose()
  await until(() => grace.state.autosaveEnabled)
  await settle()
}

describe('Cloud document rooms, a tab that kept an older design', () => {
  test('it shows the newer design the room holds, counts no edit, and saves nothing once it saves for the room', async () => {
    const tabs = await olderTabInNewerRoom()
    const { grace, room, marked, saved, uploads } = tabs
    await adaLeaves(tabs)

    expect({
      pages: pagesOf(grace.graph),
      name: grace.state.documentName,
      gracesEdits: room.session.saves.counts().get(String(room.session.clientId)) ?? 0,
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length,
      tabUnsaved: grace.hasUnsavedChanges(),
      saves: saved.length,
      uploads: uploads.length
    }).toEqual({
      pages: NEWER_PAGES,
      name: 'QC · approved',
      gracesEdits: 0,
      roomUnsaved: false,
      markedChanged: 0,
      tabUnsaved: false,
      saves: 0,
      uploads: 0
    })
  })

  test('its save holds the pages the room holds, never its own older copies of them beside them', async () => {
    const { grace } = await olderTabInNewerRoom()
    const file = await exportFigFile(grace.graph)

    expect(pagesOf(await parseFigFile(Uint8Array.from(file).buffer, { populate: 'all' }))).toEqual(
      NEWER_PAGES
    )
  })

  test('an edit it makes there still counts and is marked changed', async () => {
    const tabs = await olderTabInNewerRoom()
    const { grace, room, marked } = tabs
    await adaLeaves(tabs)
    const [qc] = grace.graph.getPages()
    const a = qc && grace.graph.getChildren(qc.id).find((node) => node.name === 'A')
    if (!a) throw new Error('Expected A')
    grace.graph.updateNode(a.id, { name: 'A edited' })
    await settle()

    expect({
      gracesEdits: (room.session.saves.counts().get(String(room.session.clientId)) ?? 0) > 0,
      roomUnsaved: room.session.saves.unsaved(),
      markedChanged: marked.length > 0,
      tabUnsaved: grace.hasUnsavedChanges()
    }).toEqual({ gracesEdits: true, roomUnsaved: true, markedChanged: true, tabUnsaved: true })
  })
})
