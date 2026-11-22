/**
 * Stored files, a stand-in reader worker and room steps for the tests of pages another tab read; the
 * tabs themselves, the page switch and the room's settling are component-tabs.ts's.
 */
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { parseFigBuffer } from '@open-pencil/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { guidToString } from '@open-pencil/kiwi/fig/guid'
import { type Fill, SceneGraph, type SceneNode } from '@open-pencil/scene-graph'
import { asDouble } from '@open-pencil/test-support/doubles'
import { variant, variantSet } from '@open-pencil/test-support/fig/library-variants'

import { createEditorStore, type EditorStore } from '@/app/editor/session'

import { registerFigPopulationWorker, stopFigReaderWorker } from '#core/kiwi/fig/population/client'
import type {
  FigSessionPopulateRequest,
  FigSessionRequest,
  FigSessionResponse
} from '#core/kiwi/fig/session/protocol'

import { cleanups, openRoom, startRelay, until } from '#tests/helpers/collab/cloud'
import { pageNamed, tabReading } from '#tests/helpers/collab/component-tabs'

/** How a stored file differs from the one the fault was found in. */
export interface StoredFileShape {
  /** The first page has the bar, so each tab builds its component when it opens. */
  coverBar?: boolean
  /** The component's page holds a frame of notes beside it, which only reading that page brings. */
  notes?: boolean
  /** A fourth page, More, with another bar. */
  more?: boolean
  /** The bar's component holds a small Dot instance after its fill and rest, as a button an icon. */
  dot?: boolean
  /** A fill style, Brand/Fill, that the frame One on Screens uses, and a Swatch frame on More. */
  fillStyle?: boolean
  /** An Icon set on Parts, Kind=Star and Kind=Heart, and the bar's component holds a Star, last. */
  icon?: boolean
  /** With `dot`, the Dot holds a Pip instance after its spot: an instance two levels down. */
  pip?: boolean
  /** A Badge component on Parts, holding a Mark, with an instance on Screens and one on More. */
  badge?: boolean
}

const BRAND: Fill = {
  type: 'SOLID',
  color: { r: 0.1, g: 0.4, b: 0.9, a: 1 },
  opacity: 1,
  visible: true
}

/** A Dot component on Parts, holding a Pip instance when `pip`, and a Dot instance in the bar's. */
function addDot(graph: SceneGraph, partsId: string, progressId: string, pip?: boolean) {
  const dotComponent = graph.createNode('COMPONENT', partsId, {
    name: 'Dot',
    width: 8,
    height: 8,
    y: 300
  })
  graph.createNode('ELLIPSE', dotComponent.id, { name: 'Spot', width: 8, height: 8 })
  if (pip) {
    const pipComponent = graph.createNode('COMPONENT', partsId, {
      name: 'Pip',
      width: 4,
      height: 4,
      y: 500
    })
    graph.createNode('ELLIPSE', pipComponent.id, { name: 'Core', width: 4, height: 4 })
    graph.createInstance(pipComponent.id, dotComponent.id, { name: 'Pip' })
  }
  graph.createInstance(dotComponent.id, progressId, { name: 'Dot' })
}

/** An Icon set on Parts, Kind=Star and Kind=Heart, and a Star instance last in the bar's component. */
function addIcon(graph: SceneGraph, partsId: string, progressId: string) {
  const set = variantSet(graph, partsId, 'Icon', 'Kind')
  graph.updateNode(set.id, { y: 400 })
  const [star] = ['Star', 'Heart'].map((kind, index) =>
    variant(graph, set.id, 'Kind', kind, index * 120)
  )
  graph.createInstance(star.id, progressId, { name: 'Icon' })
}

/** A Badge component on Parts, holding a Mark, with an instance named Seal on each page given. */
function addBadge(graph: SceneGraph, partsId: string, pageIds: readonly string[]) {
  const badge = graph.createNode('COMPONENT', partsId, {
    name: 'Badge',
    width: 16,
    height: 16,
    y: 700
  })
  graph.createNode('ELLIPSE', badge.id, { name: 'Mark', width: 8, height: 8 })
  for (const pageId of pageIds) graph.createInstance(badge.id, pageId, { name: 'Seal', y: 200 })
}

/** The parts the shape asks for beside the bar's component, with their instances. */
function addParts(
  graph: SceneGraph,
  { dot, pip, icon, badge }: StoredFileShape,
  ids: { parts: string; progress: string; pages: readonly string[] }
) {
  if (dot) addDot(graph, ids.parts, ids.progress, pip)
  if (icon) addIcon(graph, ids.parts, ids.progress)
  if (badge) addBadge(graph, ids.parts, ids.pages)
}

/**
 * A small stored file shaped like the one the fault was found in: a first page with an instance of
 * a progress bar, a second page of three frames with another, and the component on a third page
 * beside a frame of notes, which only reading that page brings.
 * Each instance is 358 wide, its fill set to 90 and its rest at the 268 left. A tab reads a page
 * only when it shows it.
 */
export async function storedFile(shape: StoredFileShape = {}): Promise<Uint8Array> {
  const { coverBar = true, notes = true, more = false, fillStyle = false } = shape
  await initCodec()
  const graph = new SceneGraph()
  const cover = graph.getPages()[0]
  if (!cover) throw new Error('Expected a page')
  graph.updateNode(cover.id, { name: 'Cover' })
  const screens = graph.addPage('Screens')
  const parts = graph.addPage('Parts')
  const morePage = more ? graph.addPage('More') : undefined
  const progress = graph.createNode('COMPONENT', parts.id, {
    name: 'Progress',
    layoutMode: 'HORIZONTAL',
    width: 396,
    height: 8
  })
  graph.createNode('RECTANGLE', progress.id, { name: 'Fill', width: 396, height: 8 })
  graph.createNode('RECTANGLE', progress.id, { name: 'Rest', width: 0, height: 8, layoutGrow: 1 })
  if (notes) graph.createNode('FRAME', parts.id, { name: 'Notes', width: 200, height: 100, y: 100 })
  const pages = morePage ? [screens.id, morePage.id] : [screens.id]
  addParts(graph, shape, { parts: parts.id, progress: progress.id, pages })
  const style = fillStyle
    ? graph.createNode('RECTANGLE', parts.id, {
        name: 'Brand/Fill',
        fills: [BRAND],
        sharedStyleType: 'FILL',
        internalOnly: true
      })
    : undefined
  if (style) style.source.id = 'style:brand-fill'
  const styled = style ? { fills: [BRAND], fillStyleId: style.source.id } : {}
  if (coverBar) barOf(graph, progress.id, cover.id)
  for (const name of ['One', 'Two', 'Three']) {
    graph.createNode('FRAME', screens.id, {
      name,
      width: 40,
      height: 40,
      ...(name === 'One' ? styled : {})
    })
  }
  barOf(graph, progress.id, screens.id)
  if (morePage) barOf(graph, progress.id, morePage.id)
  if (morePage && style) {
    graph.createNode('FRAME', morePage.id, { name: 'Swatch', width: 40, height: 40, ...styled })
  }
  return exportFigFile(graph)
}

/** An instance of the progress bar named Bar, 358 wide, its fill 90 and its rest 268. */
function barOf(graph: SceneGraph, componentId: string, pageId: string) {
  const bar = graph.createInstance(componentId, pageId, { name: 'Bar', width: 358, y: 100 })
  if (!bar) throw new Error('The component has no instance')
  const [fill, rest] = graph.getChildren(bar.id)
  if (!fill || !rest) throw new Error('Expected the fill and the rest')
  graph.updateNode(fill.id, { width: 90 })
  graph.updateNode(rest.id, { width: 268 })
}

/** The widths of the fill and the rest of the bar on a page. */
export function barOn(graph: SceneGraph, pageName: string): number[] {
  const page = graph.getPages().find((candidate) => candidate.name === pageName)
  const bar = page && graph.getChildren(page.id).find((node) => node.name === 'Bar')
  if (!bar) throw new Error(`Expected the bar on ${pageName}`)
  return graph.getChildren(bar.id).map((node) => node.width)
}

/** The names of the layers in the bar on a page, and of the layers in each of its dots. */
export function dotOn(graph: SceneGraph, pageName: string) {
  const page = graph.getPages().find((candidate) => candidate.name === pageName)
  const bar = page && graph.getChildren(page.id).find((node) => node.name === 'Bar')
  if (!bar) throw new Error(`Expected the bar on ${pageName}`)
  const layers = graph.getChildren(bar.id)
  return {
    bar: layers.map((node) => node.name),
    dots: layers
      .filter((node) => node.name === 'Dot')
      .map((dot) => graph.getChildren(dot.id).map((node) => node.name))
  }
}

/** The names of the layers in the pip of the dot in the bar on a page. */
export function pipOn(graph: SceneGraph, pageName: string): string[] {
  const page = graph.getPages().find((candidate) => candidate.name === pageName)
  const bar = page && graph.getChildren(page.id).find((node) => node.name === 'Bar')
  const dot = bar && graph.getChildren(bar.id).find((node) => node.name === 'Dot')
  const pip = dot && graph.getChildren(dot.id).find((node) => node.name === 'Pip')
  if (!pip) throw new Error(`Expected the pip in the bar on ${pageName}`)
  return graph.getChildren(pip.id).map((node) => node.name)
}

/** How many layers of a graph are the fill style Brand/Fill. */
export function brandStyles(graph: SceneGraph): number {
  return [...graph.nodes.values()].filter(
    (node) => node.sharedStyleType === 'FILL' && node.name === 'Brand/Fill'
  ).length
}

/** How many records of a saved file have this name. */
export function savedRecordsNamed(bytes: Uint8Array, name: string): number {
  return parseFigBuffer(bytes.slice().buffer).nodeChanges.filter((record) => record.name === name)
    .length
}

/** The height of the fill of the bar on a page. */
export function fillHeightOn(graph: SceneGraph, pageName: string): number | undefined {
  const page = graph.getPages().find((candidate) => candidate.name === pageName)
  const bar = page && graph.getChildren(page.id).find((node) => node.name === 'Bar')
  return bar ? graph.getChildren(bar.id)[0]?.height : undefined
}

/** The names of the layers of the bar's component, on its page. */
export function progressLayers(graph: SceneGraph): string[] {
  const parts = graph.getPages().find((page) => page.name === 'Parts')
  const progress = parts && graph.getChildren(parts.id).find((node) => node.name === 'Progress')
  if (!progress) throw new Error('Expected the bar’s component')
  return graph.getChildren(progress.id).map((node) => node.name)
}

/** The variants a saved file holds in the Chip and Icon sets, by the set's name. */
export function savedVariants(bytes: Uint8Array): Record<string, string[]> {
  const records = parseFigBuffer(bytes.slice().buffer).nodeChanges
  const names = new Map<string, string>()
  for (const record of records)
    if (record.guid) names.set(guidToString(record.guid), record.name ?? '')
  const sets: Record<string, string[]> = {}
  for (const record of records) {
    const parentGuid = record.parentIndex?.guid
    const set = parentGuid ? names.get(guidToString(parentGuid)) : undefined
    if (record.type === 'SYMBOL' && (set === 'Chip' || set === 'Icon')) {
      sets[set] = [...(sets[set] ?? []), record.name ?? ''].toSorted()
    }
  }
  return sets
}

/** The x of a page's top layer. */
export function xOf(graph: SceneGraph, pageName: string, layerName: string): number | undefined {
  const page = graph.getPages().find((candidate) => candidate.name === pageName)
  return page && graph.getChildren(page.id).find((node) => node.name === layerName)?.x
}

/** Every layer on every page. */
export function layerCount(graph: SceneGraph): number {
  let count = 0
  const walk = (id: string) => {
    for (const child of graph.getChildren(id)) {
      count++
      walk(child.id)
    }
  }
  for (const page of graph.getPages()) walk(page.id)
  return count
}

/**
 * Each page by name, Figma's internal canvas too: how many layers it holds, and the ids of those
 * no instance holds, which a reader keeps from the file. A layer inside an instance takes its id
 * as the reader fills the instance, in reading order, so those are counted and never compared by id.
 */
export function pagesById(graph: SceneGraph): Record<string, { layers: number; saved: string[] }> {
  const pages: Record<string, { layers: number; saved: string[] }> = {}
  for (const page of graph.getPages(true)) {
    const held = { layers: 0, saved: [] as string[] }
    const stack = graph.getChildren(page.id).map((node) => ({ node, inside: false }))
    for (let item = stack.pop(); item; item = stack.pop()) {
      held.layers += 1
      if (!item.inside) held.saved.push(item.node.id)
      const inside = item.inside || item.node.type === 'INSTANCE'
      for (const child of graph.getChildren(item.node.id)) stack.push({ node: child, inside })
    }
    pages[page.name] = { layers: held.layers, saved: held.saved.sort() }
  }
  return pages
}

/** A saved file as the next tab to open it reads it, every page. */
export function reopened(bytes: Uint8Array): Promise<SceneGraph> {
  return parseFigFile(Uint8Array.from(bytes).buffer, { populate: 'all' })
}

/** A tab that opened a stored file as the editor does, its first page read. */
export async function openedFile(bytes: Uint8Array): Promise<EditorStore> {
  const store = createEditorStore(
    await parseFigFile(Uint8Array.from(bytes).buffer, { populate: 'first-page' })
  )
  cleanups.push(() => store.preparationController.dispose())
  return store
}

/** The names of a page's top layers, sorted. */
export const layersOn = (graph: SceneGraph, name: string) => {
  const page = graph.getPages().find((candidate) => candidate.name === name)
  if (!page) throw new Error(`Expected a page named ${name}`)
  return graph
    .getChildren(page.id)
    .map((node) => node.name)
    .sort()
}

/** One stored document's Cloud room; each tab opens the stored file, then joins. */
export async function cloudDocument(shape?: StoredFileShape) {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedFile(shape)
  let seeded = false
  return {
    file,
    async join(name: string) {
      const store = await tabReading('this thread', file)
      const room = openRoom(relay, store, { documentId, name })
      if (seeded) {
        await until(() => room.session.hasDocument.value && room.session.peers.value.length > 0)
      } else {
        await until(() => room.session.roomHasDocument())
        seeded = true
      }
      return store
    }
  }
}

/** Two tabs of one stored document in its Cloud room, each showing its first page. */
export async function twoTabs() {
  const document = await cloudDocument()
  const ann = await document.join('Ann')
  const bob = await document.join('Bob')
  return { ann, bob, file: document.file }
}

/** Layers a page load brings, as a reader worker sends them, on a page of `graph`. */
export function loadedLayers(pageId: string, count: number): SceneNode[] {
  const source = new SceneGraph()
  const page = source.addPage('Loaded')
  return Array.from({ length: count }, (_, index): SceneNode => ({
    ...structuredClone(source.createNode('RECTANGLE', page.id, { name: `Loaded ${index}` })),
    parentId: pageId
  }))
}

/**
 * A reader worker for `graph` that loads a page only as the test sends it the pieces, through a
 * real message port, as the app's worker answers its population client. It keeps the page loads
 * it is asked for, with each request's id, and whether it was stopped, ended or retired.
 */
export function standInReader(graph: SceneGraph) {
  const channel = new MessageChannel()
  const requests: FigSessionPopulateRequest[] = []
  const ended = { stopped: false, terminated: false, retired: false }
  channel.port2.onmessage = (event: MessageEvent<FigSessionRequest>) => {
    if (event.data.type === 'populate') requests.push(event.data)
    if (event.data.type === 'retire') ended.retired = true
  }
  // A worker has no script to run here; the port carries everything it would say.
  const worker = asDouble<Worker>({
    terminate: () => {
      ended.terminated = true
    },
    postMessage: () => undefined,
    onerror: null,
    onmessage: null
  })
  registerFigPopulationWorker(graph, worker, channel.port1, () => {
    ended.stopped = true
  })
  cleanups.push(() => {
    stopFigReaderWorker(graph)
    channel.port2.close()
  })
  return {
    requests,
    ended,
    send: (data: FigSessionResponse) => channel.port2.postMessage(data)
  }
}

/** Edits the component's fill to 12 tall in `tab`, as a person does. */
export function makeFillTaller(tab: EditorStore) {
  const progress = tab.graph.getChildren(pageNamed(tab.graph, 'Parts'))[0]
  const fill = progress && tab.graph.getChildren(progress.id).find((node) => node.name === 'Fill')
  if (!fill) throw new Error('Expected the component’s fill')
  tab.updateNodeWithUndo(fill.id, { height: 12 }, 'Fill height')
}
