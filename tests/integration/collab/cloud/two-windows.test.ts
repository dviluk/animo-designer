import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

import {
  cleanups,
  closeAfterTest,
  cloudRoomId,
  heldJoin,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import { READERS, settle, showPage, tabReading } from '#tests/helpers/collab/component-tabs'
import { testPath } from '#tests/helpers/paths'

afterEach(runCleanups)

/**
 * A stored design whose copies have no records of their own: components with a nested instance and
 * a group, placed on two pages and once more on its own, and a page of plain frames.
 */
async function exportedDesign(): Promise<Uint8Array> {
  await initCodec()
  const graph = new SceneGraph()
  const [cover] = graph.getPages()
  if (!cover) throw new Error('Expected a page')
  graph.updateNode(cover.id, { name: 'Cover' })
  const screens = graph.addPage('Screens')
  const parts = graph.addPage('Parts')
  const more = graph.addPage('More')
  const progress = graph.createNode('COMPONENT', parts.id, {
    name: 'Progress',
    layoutMode: 'HORIZONTAL',
    width: 396,
    height: 8
  })
  graph.createNode('RECTANGLE', progress.id, { name: 'Fill', width: 300, height: 8 })
  graph.createNode('RECTANGLE', progress.id, { name: 'Rest', width: 88, height: 8, layoutGrow: 1 })
  const dot = graph.createNode('COMPONENT', parts.id, { name: 'Dot', width: 8, height: 8, y: 300 })
  graph.createNode('ELLIPSE', dot.id, { name: 'Spot', width: 8, height: 8 })
  graph.createInstance(dot.id, progress.id, { name: 'Dot' })
  const card = graph.createNode('COMPONENT', parts.id, {
    name: 'Card',
    width: 100,
    height: 40,
    y: 400
  })
  const cap = graph.createNode('GROUP', card.id, { name: 'Cap', width: 20, height: 20 })
  graph.createNode('RECTANGLE', cap.id, { name: 'Mark', width: 20, height: 20 })
  for (const name of ['One', 'Two', 'Three']) {
    graph.createNode('FRAME', screens.id, { name, width: 40, height: 40 })
  }
  for (const page of [screens, more]) {
    graph.createInstance(progress.id, page.id, { name: 'Bar', width: 358, y: 100 })
    graph.createInstance(card.id, page.id, { name: 'Tile', y: 200 })
  }
  graph.createInstance(dot.id, screens.id, { name: 'Solo', x: 500, y: 100 })
  return exportFigFile(graph)
}

/** A file from Figma, with slots and their content, whose copies have no records of their own. */
async function figmaFile(): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(testPath('fixtures', 'slots.fig')).arrayBuffer())
}

const FILES = [
  ['the fork’s own export', exportedDesign],
  ['a file from Figma', figmaFile]
] as const

/** A tab on this thread that reads no page at the open, so the test chooses the order of every page. */
async function unreadTab(bytes: Uint8Array): Promise<EditorStore> {
  const store = createEditorStore(
    await parseFigFile(Uint8Array.from(bytes).buffer, { populate: 'none' })
  )
  cleanups.push(() => store.preparationController.dispose())
  return store
}

function pathOf(graph: SceneGraph, node: SceneNode): string {
  const names: string[] = []
  for (let at: SceneNode | undefined = node; at && at.id !== graph.rootId;) {
    names.unshift(at.name)
    at = at.parentId ? graph.getNode(at.parentId) : undefined
  }
  return names.join(' / ')
}

/** Each layer's ids by its path of names, the root left out. */
function idsByPath(graph: SceneGraph): Record<string, string[]> {
  const ids: Record<string, string[]> = {}
  for (const node of graph.getAllNodes()) {
    if (node.id === graph.rootId) continue
    const path = pathOf(graph, node)
    ids[path] = [...(ids[path] ?? []), node.id].toSorted()
  }
  return ids
}

/** Opens a tab's room held back, as a room still on its way, and shows `pages` in order meanwhile. */
async function readWhileHeld(
  relay: Awaited<ReturnType<typeof startRelay>>,
  tab: EditorStore,
  documentId: string,
  name: string,
  pages: readonly string[]
) {
  const held = heldJoin(relay.join(documentId, name, 'edit', 'user'))
  const room = openCloudDocumentRoom(tab, {
    roomId: cloudRoomId(documentId),
    transport: held.join,
    permission: 'edit'
  })
  closeAfterTest(room)
  for (const page of pages) await showPage(tab, page)
  await settle()
  return { room, release: held.release }
}

describe('two windows on one design: every layer takes its id from the file alone', () => {
  for (const [kind, stored] of FILES) {
    for (const reader of READERS) {
      test(`two windows that read the pages of ${kind} in opposite orders name every layer the same way, the first on ${reader}`, async () => {
        const file = await stored()
        const relay = await startRelay()
        const documentId = crypto.randomUUID()
        const bob = await tabReading(reader, file)
        const ann = await unreadTab(file)
        // Bob shows the first page at the open and the rest in order; Ann shows every page the other way.
        const pages = bob.graph.getPages().map((page) => page.name)
        const bobRoom = await readWhileHeld(relay, bob, documentId, 'Bob', pages.slice(1))
        const annRoom = await readWhileHeld(relay, ann, documentId, 'Ann', pages.toReversed())
        // What each window read on its own, before either window's writes reach the other.
        const read = { bob: idsByPath(bob.graph), ann: idsByPath(ann.graph) }
        bobRoom.release()
        annRoom.release()
        await until(
          () => bobRoom.room.session.hasDocument.value && annRoom.room.session.hasDocument.value
        )
        await settle()
        const joined = { bob: idsByPath(bob.graph), ann: idsByPath(ann.graph) }

        expect(pages.length).toBeGreaterThan(1)
        expect(read.ann).toEqual(read.bob)
        // Once their writes meet, neither window holds a layer twice or under another id.
        expect(joined).toEqual({ bob: read.bob, ann: read.bob })
      })
    }
  }
})
