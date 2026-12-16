import 'fake-indexeddb/auto'
import { afterEach, describe, expect, test } from 'bun:test'

import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'
import { errorMessage } from '@open-pencil/std/errors'

import { openCloudDocumentRoom } from '@/app/cloud/rooms/live'
import { createEditorStore, type EditorStore } from '@/app/editor/session'

import { stopFigReaderWorker } from '#core/kiwi/fig/population/client'
import { populateFigPage, readerCheckpoint } from '#core/kiwi/fig/session/document-state'

import {
  cleanups,
  closeAfterTest,
  cloudRoomId,
  heldJoin,
  openRoom,
  runCleanups,
  startRelay,
  until
} from '#tests/helpers/collab/cloud'
import {
  pageNamed,
  READERS,
  settle,
  showPage,
  tabReading
} from '#tests/helpers/collab/component-tabs'
import {
  layersOn,
  reopened,
  savedRecordsNamed,
  standInReader,
  storedFile
} from '#tests/helpers/collab/pages'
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

/** Every layer under the named page as a reader builds it, parents first, each by its GUID. */
async function pageAsTheWorkerSends(file: Uint8Array, name: string, pageId: string) {
  const read = await reopened(file)
  const page = read.getPages().find((candidate) => candidate.name === name)
  if (!page) throw new Error(`Expected ${name}`)
  const out: SceneNode[] = []
  const visit = (id: string, parentId: string) => {
    for (const node of read.getChildren(id)) {
      out.push({ ...structuredClone(node), parentId })
      visit(node.id, node.id)
    }
  }
  visit(page.id, pageId)
  return out
}

/** Whether the Bar on a page has its main component in the graph; null with no Bar there. */
function barKeepsItsComponent(graph: SceneGraph, pageName: string): boolean | null {
  const page = graph.getPages().find((candidate) => candidate.name === pageName)
  const bar = page && graph.getChildren(page.id).find((node) => node.name === 'Bar')
  if (!bar) return null
  return !!bar.componentId && graph.getNode(bar.componentId) !== undefined
}

const LOAD_ENDINGS = [
  'answered after this thread read Screens',
  'stopped with nothing read here',
  'stopped after this thread read Screens',
  'stopped after Ann showed Parts and this thread read Screens',
  'replaced by a quicker switch to Screens, then stopped',
  'closed while Parts loads'
] as const

describe('two windows on one design: a page load reaches the graph whole or not at all', () => {
  for (const ending of LOAD_ENDINGS) {
    test(`a load of Parts in Bob's reader worker, ${ending}, loses no layer of Parts or Progress in either window, and every save lands`, async () => {
      const relay = await startRelay()
      const documentId = crypto.randomUUID()
      const file = await storedFile({ coverBar: false })
      const stored = layersOn(await reopened(file), 'Parts')
      const ann = await tabReading('this thread', file)
      const annRoom = openRoom(relay, ann, { documentId, name: 'Ann' })
      await until(() => annRoom.session.roomHasDocument())
      const bob = await tabReading('the reader worker', file)
      const checkpoint = readerCheckpoint(bob.graph)
      if (!checkpoint) throw new Error('Expected the reader’s checkpoint')
      // The worker gives way to one that answers only as the test says, through the same client.
      stopFigReaderWorker(bob.graph)
      const reader = standInReader(bob.graph)
      const bobRoom = openRoom(relay, bob, { documentId, name: 'Bob' })
      await until(() => bobRoom.session.hasDocument.value && bobRoom.session.peers.value.length > 0)
      await settle()

      // Bob shows Parts, which no window has read: the worker sends all of it in one piece.
      const parts = pageNamed(bob.graph, 'Parts')
      const showing = showPage(bob, 'Parts')
      await until(() => reader.requests.length > 0)
      const request = reader.requests.at(-1)
      if (!request) throw new Error('Expected a page load')
      const pieces = await pageAsTheWorkerSends(file, 'Parts', parts)
      reader.send({ type: 'population-chunk', requestId: request.requestId, created: pieces })
      await settle()
      if (ending === 'stopped after Ann showed Parts and this thread read Screens') {
        await showPage(ann, 'Parts')
        await settle()
      }
      // What each window holds of Parts once the pieces were sent: an ending loses none of it.
      const held = { bob: layersOn(bob.graph, 'Parts'), ann: layersOn(ann.graph, 'Parts') }
      if (ending.endsWith('this thread read Screens')) {
        populateFigPage(bob.graph, pageNamed(bob.graph, 'Screens'))
      }
      const switching = ending.startsWith('replaced by') ? showPage(bob, 'Screens') : undefined
      if (ending === 'answered after this thread read Screens') {
        reader.send({
          type: 'population-result',
          requestId: request.requestId,
          baseRevision: request.baseRevision,
          populated: true,
          checkpoint,
          delta: {
            created: [],
            updated: [
              [
                parts,
                {
                  childIds: pieces
                    .filter((layer) => layer.parentId === parts)
                    .map((layer) => layer.id)
                }
              ]
            ],
            deleted: [],
            populatedRootIds: [parts]
          }
        })
      } else if (ending === 'closed while Parts loads') {
        // As the app closes a tab: its store goes at once, and its room once the tabs change.
        bob.preparationController.dispose()
        bob.dispose()
      } else stopFigReaderWorker(bob.graph)
      await Promise.allSettled([showing, switching])
      await settle()

      /**
       * Whether a window still holds every layer of Parts it held once the pieces were sent, keeps
       * Screens' Bar on its component, and saves, after one new frame on Cover, a file holding all
       * of Parts and Progress.
       */
      const kept = async (tab: EditorStore, name: string, before: readonly string[]) => {
        const now = layersOn(tab.graph, 'Parts')
        tab.graph.createNode('FRAME', pageNamed(tab.graph, 'Cover'), {
          name,
          width: 10,
          height: 10
        })
        await settle()
        let saved: string | boolean
        try {
          const bytes = await exportFigFile(tab.graph)
          const reopenedParts = layersOn(await reopened(bytes), 'Parts')
          saved =
            stored.every((layer) => reopenedParts.includes(layer)) &&
            savedRecordsNamed(bytes, 'Progress') > 0
        } catch (error) {
          saved = errorMessage(error)
        }
        return {
          keptItsParts: before.every((layer) => now.includes(layer)),
          barKeepsItsComponent: barKeepsItsComponent(tab.graph, 'Screens') !== false,
          saved
        }
      }
      const whole = { keptItsParts: true, barKeepsItsComponent: true, saved: true }
      const closed = ending === 'closed while Parts loads'
      expect({
        bob: closed ? whole : await kept(bob, 'Bob’s frame', held.bob),
        ann: await kept(ann, 'Ann’s frame', held.ann)
      }).toEqual({ bob: whole, ann: whole })
    })
  }
})

describe('two windows on one design: a component the room deleted stays for its instances when a resume goes on', () => {
  test('Ann deletes the Progress component Bob’s worker built, then Bob’s reader worker stops: Bob shows Parts and Cover, and Progress stays on the internal page in both windows', async () => {
    const relay = await startRelay()
    const documentId = crypto.randomUUID()
    const file = await storedFile({ coverBar: false })
    const ann = await tabReading('this thread', file)
    const annRoom = openRoom(relay, ann, { documentId, name: 'Ann' })
    await until(() => annRoom.session.roomHasDocument())
    const bob = await tabReading('the reader worker', file)
    const bobRoom = openRoom(relay, bob, { documentId, name: 'Bob' })
    await until(() => bobRoom.session.hasDocument.value && bobRoom.session.peers.value.length > 0)
    // Bob shows Screens: his worker builds Progress for its Bar, and the room brings it to Ann.
    await showPage(bob, 'Screens')
    await settle()
    const progressIn = (graph: SceneGraph) =>
      [...graph.getAllNodes()].filter(
        (node) => node.type === 'COMPONENT' && node.name === 'Progress'
      )
    const internal = (graph: SceneGraph) =>
      progressIn(graph).map((node) => graph.getNode(node.parentId ?? '')?.internalOnly === true)
    // A window takes the room's layers of a page as it shows that page: Ann shows Parts, where
    // Bob's worker built Progress.
    await showPage(ann, 'Parts')
    await until(() => progressIn(ann.graph).length > 0)
    // Ann deletes it as the editor does: a main component its instances still use moves to the
    // internal page, as Figma keeps it (upstream's #2527), and the room moves it in Bob's window too.
    ann.select(progressIn(ann.graph).map((node) => node.id))
    ann.deleteSelected()
    await until(() => internal(bob.graph).length > 0 && internal(bob.graph).every(Boolean))
    await settle()

    // The worker's checkpoint still names Progress; every load from here resumes from it.
    stopFigReaderWorker(bob.graph)
    const shown: Record<string, string> = {}
    for (const name of ['Parts', 'Cover']) {
      try {
        await showPage(bob, name)
        shown[name] = 'shown'
      } catch (error) {
        shown[name] = errorMessage(error)
      }
    }
    await settle()
    expect({
      shown,
      parts: layersOn(bob.graph, 'Parts'),
      progress: { bob: internal(bob.graph), ann: internal(ann.graph) }
    }).toEqual({
      shown: { Parts: 'shown', Cover: 'shown' },
      parts: ['Notes'],
      progress: { bob: [true], ann: [true] }
    })
  })
})
