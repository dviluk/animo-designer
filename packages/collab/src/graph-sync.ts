import { isEmptyObject, isEqual, omit, pickBy } from 'es-toolkit'
import * as Y from 'yjs'

import type { SceneGraph } from '@open-pencil/scene-graph'
import { instanceMainComponent } from '@open-pencil/scene-graph/instances'
import { siblingOrderKeys } from '@open-pencil/scene-graph/order-keys'
import { layerImageHashes } from '@open-pencil/scene-graph/transfer'
import { appendAll } from '@open-pencil/std/arrays'

import { removeAroundDrawn } from './drawn-layers'
import type { CollabEditor } from './editor'
import {
  createFileLoad,
  createHeldBackLayers,
  isFileLoadEmpty,
  markedPages,
  markRoomPages,
  settleFileLoad,
  type FileLoad,
  type FileLoadOutcome
} from './file-pages'
import { decodeNodeFromYjs, DOCUMENT_NODE_FIELDS, syncEncodedNodeToYMap } from './node/codec'
import { takeMarks } from './node/marks'
import { createOwnEdits, putBack } from './own-edits'
import { FILE_LOAD_ORIGIN } from './saves'
import {
  claimRoot,
  markTreeFormat,
  readOrderKey,
  readPage,
  readParentEntries,
  readRoot,
  writeOrderKey,
  writePage,
  writeParentEntry,
  writeRootEntries,
  type YNodes
} from './shared-tree/fields'
import {
  applySharedTree,
  createLocalEdit,
  createSharedTree,
  isLocalEditEmpty,
  keepSharedLayers,
  pageOf,
  recordLocalLayers,
  writeLocalPlacement,
  type LocalEdit,
  type SharedTree
} from './shared-tree/sync'

type YImages = Y.Map<Uint8Array>

type GraphBindingOptions = {
  editor: CollabEditor
  getYdoc: () => Y.Doc | null
  getYnodes: () => YNodes | null
  getSuppressGraphSync: () => boolean
  /** `stored` says the edit holds only what the stored document brings, which is no edit. */
  syncLocalEdit: (edit: LocalEdit, stored?: boolean) => void
  /**
   * Settles what a load from the editor's file added with the room, once the load ends. Without
   * it, a load reaches the room as any edit does.
   */
  syncFileLoad?: (load: FileLoad) => void
}

type YjsObserverOptions = {
  editor: CollabEditor
  ynodes: YNodes
  yimages: YImages
  /** Whether the room names an image by reference, which keeps it when its bytes leave. */
  hasImageRef?: (name: string) => boolean
  getSuppressYjsEvents: () => boolean
  setSuppressGraphSync: (value: boolean) => void
  applyYjsToGraph: (events: Y.YEvent<Y.Map<unknown>>[]) => void
}

type YjsGraphSyncOptions = {
  getEditor: () => CollabEditor
  getYdoc: () => Y.Doc | null
  getYnodes: () => YNodes | null
  getYimages: () => YImages | null
  /** Takes an image a layer uses to share some other way; false writes its bytes into the room. */
  shareImage?: (name: string, bytes: Uint8Array) => boolean
  setSuppressYjsEvents: (value: boolean) => void
  /**
   * Called after the room's layers reach the graph, which may have removed some, such as the page
   * the editor shows.
   */
  onApplied?: () => void
}

function logCollabSyncError(context: string, error: unknown) {
  console.error(`[Collab] ${context}:`, error)
}

/**
 * Collects the graph events of one edit and syncs them once, after the edit, in one Yjs
 * transaction, so a move writes its parent entry and order key against the final layer order.
 */
export function bindCollabGraphEvents({
  editor,
  getYdoc,
  getYnodes,
  getSuppressGraphSync,
  syncLocalEdit,
  syncFileLoad
}: GraphBindingOptions) {
  let edit = createLocalEdit()
  /**
   * Whether all `edit` holds is layout derived from the stored document, as when its fonts
   * arrive; one edit of the person's among it makes it all count.
   */
  let stored = true
  let load = createFileLoad()
  /** Page loads in progress; one may arrive in several batches, settled once it ends. */
  let loading = 0
  let bound = true

  function record(update: (pending: LocalEdit) => void, createdId?: string) {
    if (getSuppressGraphSync() || !getYdoc() || !getYnodes()) return
    // Layers loaded from the file are settled with the room even on a read-only document, whose
    // room may hold them already.
    if (editor.graph.isApplyingImportedState) {
      if (isFileLoadEmpty(load) && loading === 0) queueMicrotask(flushLoad)
      update(load.edit)
      if (createdId !== undefined) load.created.add(createdId)
      return
    }
    // A read-only document makes no edits of its own; what changes it is the room's.
    if (editor.isReadOnly()) return
    if (isLocalEditEmpty(edit)) queueMicrotask(flush)
    if (!editor.graph.isApplyingDerivedLayout) stored = false
    update(edit)
  }

  function flush() {
    const pending = edit
    const pendingStored = stored
    edit = createLocalEdit()
    stored = true
    if (bound && getYdoc() && getYnodes()) syncLocalEdit(pending, pendingStored)
  }

  function flushLoad() {
    if (loading > 0) return
    const pending = load
    load = createFileLoad()
    if (!bound || !getYdoc() || !getYnodes() || isFileLoadEmpty(pending)) return
    if (syncFileLoad) syncFileLoad(pending)
    else if (!editor.isReadOnly()) syncLocalEdit(pending.edit, true)
  }

  const unbinds = [
    editor.onEditorEvent('node:updated', (id, changes) =>
      record((pending) => {
        // A direct parentId write, as a checkpoint restore makes, syncs as a move when it
        // differs from the shared tree; a childIds write re-keys the children out of order.
        pending.changed.add(id)
        if ('childIds' in changes) pending.reordered.add(id)
      })
    ),
    editor.onEditorEvent('node:created', (node) =>
      record((pending) => {
        pending.changed.add(node.id)
        pending.placed.add(node.id)
      }, node.id)
    ),
    editor.onEditorEvent('node:reparented', (nodeId, oldParentId) =>
      record((pending) => {
        pending.changed.add(nodeId)
        pending.placed.add(nodeId)
        if (oldParentId) pending.previousParents.add(oldParentId)
      })
    ),
    editor.onEditorEvent('node:reordered', (nodeId, _parentId, _index, previousParentId) =>
      record((pending) => {
        pending.placed.add(nodeId)
        if (previousParentId) pending.previousParents.add(previousParentId)
      })
    ),
    editor.onEditorEvent('node:deleted', (id) => record((pending) => pending.deleted.add(id))),
    editor.onEditorEvent('page:loading', () => {
      loading++
    }),
    editor.onEditorEvent('page:loaded', (pageId) => {
      loading = Math.max(0, loading - 1)
      // A load that was cancelled or rolled back leaves the page in the file, and the room must
      // not take it for one whose layers it holds.
      if (editor.isPagePending?.(pageId) !== true) load.pages.add(pageId)
      if (loading === 0) queueMicrotask(flushLoad)
    })
  ]
  return () => {
    // An edit made just before leaving still reaches the room.
    if (!isLocalEditEmpty(edit)) flush()
    // A page still loading is the file's to finish: the part that arrived would tell the room
    // its layers end there.
    if (loading === 0 && !isFileLoadEmpty(load)) flushLoad()
    loading = 0
    bound = false
    for (const unbind of unbinds) unbind()
  }
}

export function registerYjsObservers({
  editor,
  ynodes,
  yimages,
  hasImageRef,
  getSuppressYjsEvents,
  setSuppressGraphSync,
  applyYjsToGraph
}: YjsObserverOptions): () => void {
  function onNodes(events: Y.YEvent<Y.Map<unknown>>[]) {
    if (getSuppressYjsEvents()) return
    setSuppressGraphSync(true)
    try {
      // A collaborator's change is never an edit in progress here, such as an agent's, and it
      // carries what its edit derived, such as the layers instances gained from a component.
      editor.graph.applyPeerChangesDuring(() => applyYjsToGraph(events))
      editor.requestRender()
    } catch (error) {
      logCollabSyncError('Failed to apply remote graph changes', error)
    } finally {
      setSuppressGraphSync(false)
    }
  }

  function onImages(event: Y.YMapEvent<Uint8Array>) {
    if (getSuppressYjsEvents()) return
    try {
      for (const [key, change] of event.changes.keys) {
        if (change.action === 'add' || change.action === 'update') {
          const data = yimages.get(key)
          if (data) editor.graph.images.set(key, new Uint8Array(data))
        } else if (!hasImageRef?.(key)) {
          editor.graph.images.delete(key)
        }
      }
      editor.requestRender()
    } catch (error) {
      logCollabSyncError('Failed to apply remote image changes', error)
    }
  }

  ynodes.observeDeep(onNodes)
  yimages.observe(onImages)
  return () => {
    ynodes.unobserveDeep(onNodes)
    yimages.unobserve(onImages)
  }
}

export function createYjsGraphSync({
  getEditor,
  getYdoc,
  getYnodes,
  getYimages,
  shareImage,
  setSuppressYjsEvents,
  onApplied
}: YjsGraphSyncOptions) {
  let shared: SharedTree | null = null
  /** Loads from the file made before the room said what it holds, settled with it then. */
  let heldBackLoads: FileLoad[] = []
  /** The room's layers on pages this peer has not loaded from its file yet. */
  const waiting = createHeldBackLayers()
  const ownEdits = createOwnEdits()
  const isPagePending = (pageId: string | undefined) =>
    pageId !== undefined && getEditor().isPagePending?.(pageId) === true

  function sharedTreeOf(ydoc: Y.Doc): SharedTree {
    if (shared?.ydoc !== ydoc) {
      shared = createSharedTree(ydoc, () => getEditor().graph, getYnodes)
    }
    return shared
  }

  function writeNode(graph: SceneGraph, ynodes: YNodes, nodeId: string): void {
    const node = graph.getNode(nodeId)
    if (!node) return
    let ynode = ynodes.get(nodeId)
    if (!ynode) {
      ynode = new Y.Map()
      ynodes.set(nodeId, ynode)
    }
    syncEncodedNodeToYMap(node, ynode, nodeId === graph.rootId ? DOCUMENT_NODE_FIELDS : [])

    const localYimages = getYimages()
    if (!localYimages) return
    for (const imageHash of layerImageHashes(node)) {
      if (localYimages.has(imageHash)) {
        continue
      }
      const data = graph.images.get(imageHash)
      if (data && !shareImage?.(imageHash, data)) {
        localYimages.set(imageHash, data)
      }
    }
  }

  /**
   * Writes one local edit: changed layers' fields, deletions, and where layers now sit. `stored`
   * writes what the stored document brings, which the room's saves don't count as an edit.
   */
  function syncLocalEdit(edit: LocalEdit, stored = false) {
    const graph = getEditor().graph
    const ydoc = getYdoc()
    const ynodes = getYnodes()
    if (!ydoc || !ynodes) return
    const tree = sharedTreeOf(ydoc)
    const origin = stored ? FILE_LOAD_ORIGIN : null
    setSuppressYjsEvents(true)
    try {
      ydoc.transact((transaction) => {
        for (const id of edit.deleted) {
          if (graph.getNode(id)) {
            // Deleted and restored within the edit, as an undo can.
            edit.changed.add(id)
            edit.placed.add(id)
            continue
          }
          ynodes.delete(id)
          tree.tree.deleteLayer(id)
        }
        keepSharedLayers(tree, graph, edit)
        for (const id of edit.changed) writeNode(graph, ynodes, id)
        for (const id of edit.placed) if (!ynodes.has(id)) writeNode(graph, ynodes, id)
        writeLocalPlacement(tree, graph, ynodes, ydoc.getMap('meta'), edit)
        if (!stored)
          ownEdits.record(transaction, ynodes, new Set([...edit.changed, ...edit.placed]))
      }, origin)
    } catch (error) {
      logCollabSyncError('Failed to sync local edit', error)
    } finally {
      setSuppressYjsEvents(false)
    }
  }

  function syncNodeToYjs(nodeId: string) {
    const edit = createLocalEdit()
    edit.changed.add(nodeId)
    syncLocalEdit(edit)
  }

  /**
   * Shares this peer's whole document, as Share does: every layer, its parent with counter 0, its
   * order, and its page, with its root as the room's.
   */
  function syncAllNodesToYjs() {
    const graph = getEditor().graph
    const ydoc = getYdoc()
    const ynodes = getYnodes()
    if (!ydoc || !ynodes) return
    setSuppressYjsEvents(true)
    try {
      ydoc.transact(() => {
        for (const node of graph.getAllNodes()) writeNode(graph, ynodes, node.id)
        markRoomPages(
          ydoc,
          graph
            .getPages(true)
            .map((page) => page.id)
            .filter((id) => !isPagePending(id))
        )
        for (const node of graph.getAllNodes()) {
          const ynode = ynodes.get(node.id)
          if (!ynode) continue
          if (node.parentId === null) writeRootEntries(ynode)
          const pageId = pageOf(graph, node.id)
          if (pageId !== undefined) writePage(ynode, pageId)
          const children = node.childIds.filter((id) => graph.getNode(id)?.parentId === node.id)
          const keys = siblingOrderKeys(children.map(() => undefined))
          children.forEach((childId, index) => {
            const child = ynodes.get(childId)
            if (!child) return
            writeParentEntry(child, node.id, 0)
            writeOrderKey(child, keys[index])
          })
        }
        claimRoot(ydoc.getMap('meta'), graph.rootId)
        markTreeFormat(ydoc.getMap('meta'))
      })
      heldBackLoads = []
      recordLocalLayers(sharedTreeOf(ydoc), ynodes, ydoc.getMap('meta'), ynodes.keys())
    } catch (error) {
      logCollabSyncError('Failed to sync document', error)
    } finally {
      setSuppressYjsEvents(false)
    }
  }

  function applyYjsToGraph(events: Y.YEvent<Y.Map<unknown>>[]) {
    const ynodes = getYnodes()
    if (!ynodes) return
    const changed = new Set<string>()
    const deleted = new Set<string>()
    const graph = getEditor().graph
    const lost = ownEdits.lostIn(events, graph, ynodes)
    for (const event of events) {
      if (event.target === ynodes) {
        for (const [key, change] of event.changes.keys) {
          if (change.action === 'delete') deleted.add(key)
          else changed.add(key)
        }
        continue
      }
      // The path from the nodes map starts with the layer's id, whether its own field changed
      // or an entry of its nested parents map did.
      const [nodeId] = event.path
      if (typeof nodeId === 'string') changed.add(nodeId)
    }
    applyLayers(changed, deleted)
    if (lost.length > 0) syncLocalEdit(putBack(graph, lost))
  }

  /** Brings the graph to the room's whole document, as its layers' own changes would. */
  function applyRoom() {
    applyLayers(new Set(getYnodes()?.keys()), new Set())
  }

  /** Applies the room's copy of the layers it changed, and removes those it deleted. */
  function applyLayers(changed: ReadonlySet<string>, deleted: ReadonlySet<string>) {
    const editor = getEditor()
    const ydoc = getYdoc()
    const ynodes = getYnodes()
    if (!ydoc || !ynodes) return
    const roomRoot = readRoot(ydoc.getMap('meta'))
    for (const nodeId of changed) {
      const ynode = ynodes.get(nodeId)
      if (ynode) applyYnodeToGraph(editor.graph, nodeId, ynode, roomRoot)
    }
    const gone = [...deleted].filter((nodeId) => !ynodes.has(nodeId))
    for (const nodeId of gone) waiting.release(nodeId)
    // Moves go first, so a layer moved out of a deleted parent survives the deletion.
    applySharedTree(sharedTreeOf(ydoc), editor.graph, ynodes, ydoc.getMap('meta'), changed, gone)
    for (const nodeId of gone) editor.graph.deleteNode(nodeId)
    onApplied?.()
  }

  /**
   * Applies a layer's own fields; `applySharedTree` places it in the tree afterwards. A new layer
   * on a page this peer has not loaded from its file yet waits for that page, so the file's copy
   * of it is never built beside it. The room's tree still places it, so it joins where concurrent
   * moves and deletions leave it.
   */
  function applyYnodeToGraph(
    graph: SceneGraph,
    nodeId: string,
    ynode: Y.Map<unknown>,
    roomRoot: string | undefined,
    wait = true
  ): boolean {
    const decoded = decodeNodeFromYjs(ynode)
    // The document node's plugin data arrives entry by entry (`document/sync.ts`).
    const props: ReturnType<typeof decodeNodeFromYjs> =
      nodeId === roomRoot || nodeId === graph.rootId ? omit(decoded, DOCUMENT_NODE_FIELDS) : decoded
    const node = graph.getNode(nodeId)
    if (node) {
      // Only what differs: joining a room replays every layer, and a layer that already reads the
      // same is no change, so it neither marks the document unsaved nor costs a redraw. The text
      // picture is a cache the decoder clears, so it goes along only with a real change.
      const { textPicture, source: roomSource = node.source, ...fields } = props
      const changes = pickBy(fields, (value, key) => !isEqual(Reflect.get(node, key), value))
      const source = takeMarks(node.source, roomSource, Object.keys(changes))
      if (isEmptyObject(changes) && isEqual(node.source, source)) return false
      graph.updateNode(nodeId, { ...changes, source, textPicture })
      return true
    }
    if (wait && isPagePending(readPage(ynode))) {
      waiting.hold(nodeId)
      const ydoc = getYdoc()
      const entries = readParentEntries(ynode)
      if (ydoc && entries) sharedTreeOf(ydoc).tree.setLayer(nodeId, entries, readOrderKey(ynode))
      return false
    }
    waiting.release(nodeId)
    const type = props.type
    if (!type) return false
    graph.createNodeWithId(nodeId, type, null, { ...props, childIds: [] })
    return true
  }

  /**
   * The new instances of a load whose components the room changed: those whose component, or a
   * component nested in it, took one of `touched`. The rest match the file, as the load built them.
   */
  function instancesToSync(graph: SceneGraph, outcome: FileLoadOutcome, touched: Set<string>) {
    const components = new Set<string>()
    const pending = [...touched]
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      const component = graph.closest(id, (node) => node.type === 'COMPONENT')
      if (!component || components.has(component.id)) continue
      components.add(component.id)
      appendAll(pending, graph.instanceIndex.get(component.id) ?? [])
    }
    return outcome.newInstances.filter((id) => {
      const node = graph.getNode(id)
      const main = node ? instanceMainComponent(graph, node) : undefined
      return main !== undefined && components.has(main.id)
    })
  }

  /** Keeps a load from the file for `settleHeldBackLoads`. */
  function holdBackLoad(load: FileLoad) {
    heldBackLoads.push(load)
  }

  /**
   * Settles a load from this peer's file with the room: the loaded layers the room holds take
   * its copy, those it holds otherwise give way, and the room's layers that waited for the load
   * join the graph. `created` are layers drawn here, which stay when what they were drawn in
   * goes. Returns what of the load to send to the room.
   */
  function settleLoad(
    load: FileLoad,
    created: ReadonlySet<string> = new Set()
  ): FileLoadOutcome | null {
    const graph = getEditor().graph
    const ydoc = getYdoc()
    const ynodes = getYnodes()
    if (!ydoc || !ynodes) return null
    // Before this peer knows the room's document, the load waits to be settled with it: sent
    // now, the file's copy would overwrite what peers changed of the same layers.
    if (sharedTreeOf(ydoc).rootId === null) {
      holdBackLoad(load)
      return null
    }
    const outcome = settleFileLoad(graph, ydoc, ynodes, load)
    /** Layers whose room copy differs from the file's, whose components instances must follow. */
    const touched = new Set<string>()
    for (const id of outcome.dropped) {
      const parentId = graph.getNode(id)?.parentId
      if (parentId) touched.add(parentId)
      if (graph.getNode(id)) removeAroundDrawn(graph, ynodes, id, created)
    }
    const roomRoot = readRoot(ydoc.getMap('meta'))
    const changed = new Set(outcome.fromRoom)
    for (const id of outcome.fromRoom) {
      const ynode = ynodes.get(id)
      if (ynode && graph.getNode(id) && applyYnodeToGraph(graph, id, ynode, roomRoot))
        touched.add(id)
    }
    const shared = sharedTreeOf(ydoc)
    const built = new Set(outcome.fromRoom)
    const parentOf = (id: string) => shared.tree.parentOf(id)
    for (const id of waiting.takeReady(graph, ynodes, { parentOf, isPagePending, built })) {
      const ynode = ynodes.get(id)
      if (!ynode) continue
      applyYnodeToGraph(graph, id, ynode, roomRoot, false)
      // The tree placed it while it waited; placed again, it moves into the graph's parent.
      shared.tree.deleteLayer(id)
      changed.add(id)
      touched.add(id)
    }
    applySharedTree(shared, graph, ynodes, ydoc.getMap('meta'), changed, [])
    onApplied?.()
    return { ...outcome, newInstances: instancesToSync(graph, outcome, touched) }
  }

  /**
   * Syncs a load's new instances whose components the room changed, so they show the room's
   * components rather than the file's. What sync adds or removes is an edit of this peer's like
   * any other, and reaches the room as one.
   */
  function syncLoadedInstances(outcome: FileLoadOutcome) {
    const graph = getEditor().graph
    for (const id of outcome.newInstances) if (graph.getNode(id)) graph.syncInstance(id)
  }

  /**
   * Sends what of a load the room does not hold, and marks the pages it completes. Layers that
   * syncing the load's instances removed since are left out.
   */
  function sendLoad(outcome: FileLoadOutcome) {
    const ydoc = getYdoc()
    if (!ydoc) return
    const graph = getEditor().graph
    const send = createLocalEdit()
    for (const key of ['changed', 'placed', 'reordered', 'previousParents'] as const) {
      for (const id of outcome.send[key]) if (graph.getNode(id)) send[key].add(id)
    }
    ydoc.transact(() => {
      syncLocalEdit(send, true)
      markRoomPages(ydoc, outcome.sentPages)
    }, FILE_LOAD_ORIGIN)
  }

  /**
   * Settles the loads from the file made before the room said what it holds, once this peer's
   * document follows its root, as any later load is: the room's copy of a layer wins, and what
   * the room lacks is sent as loaded.
   */
  function settleHeldBackLoads(settle: (load: FileLoad) => void) {
    const ydoc = getYdoc()
    const rootId = ydoc ? readRoot(ydoc.getMap('meta')) : undefined
    if (!ydoc || rootId === undefined) return
    const tree = sharedTreeOf(ydoc)
    if (tree.rootId === null) tree.setRoot(rootId)
    const loads = heldBackLoads
    heldBackLoads = []
    for (const load of loads) settle(load)
  }

  /**
   * The room's pages no peer has sent, so that the room lacks a layer there says nothing of it.
   * One this peer has not shown yet may hold layers of its file too: the components that a page it
   * showed uses.
   */
  function unsentPages(): string[] {
    const ydoc = getYdoc()
    const ynodes = getYnodes()
    if (!ydoc || !ynodes) return []
    const held = markedPages(ydoc)
    return getEditor()
      .graph.getPages(true)
      .map((page) => page.id)
      .filter((id) => ynodes.has(id) && !held.has(id))
  }

  /**
   * What this peer read from its file before it opened the room, on pages no peer has sent, as
   * one load to settle with the room; what a load held back brought is that load's. `created` are
   * layers drawn here, not read.
   */
  function loadBeforeRoom(created: ReadonlySet<string> = new Set()): FileLoad {
    const load = createFileLoad()
    const graph = getEditor().graph
    const inLoad = (id: string) => heldBackLoads.some((heldBack) => heldBack.created.has(id))
    const add = (parentId: string) => {
      for (const id of graph.getNode(parentId)?.childIds ?? []) {
        if (created.has(id)) continue
        if (!inLoad(id)) load.created.add(id)
        add(id)
      }
    }
    for (const id of unsentPages()) {
      if (!isPagePending(id)) load.pages.add(id)
      add(id)
    }
    return load
  }

  /**
   * Removes the layers under the document's root that the room does not hold. A stored document
   * opened in several tabs numbers its layers afresh each time, so its copies of layers the room
   * already has would otherwise sit beside the room's own. `ownRootId` is the root the tab's own
   * copy had: once the room's root replaced it, the pages under it go too, or a save that patches
   * the opened file would keep them beside the room's. That root stays, as the file's document.
   * `created` are layers drawn here that the room is about to get, which stay when what they were
   * drawn in goes. So does a page no peer has sent, which a read-only peer read and keeps to
   * itself.
   */
  function dropLayersOutsideRoom(ownRootId?: string, created: ReadonlySet<string> = new Set()) {
    const graph = getEditor().graph
    const ynodes = getYnodes()
    if (!ynodes) return
    const outside: string[] = []
    const unsent = new Set(unsentPages())
    const visit = (id: string) => {
      if (unsent.has(id)) return
      for (const childId of graph.getNode(id)?.childIds ?? []) {
        if (created.has(childId)) continue
        if (ynodes.has(childId)) visit(childId)
        else outside.push(childId)
      }
    }
    visit(graph.rootId)
    if (ownRootId !== undefined && ownRootId !== graph.rootId) visit(ownRootId)
    for (const id of outside) removeAroundDrawn(graph, ynodes, id, created)
    // The page the tab was on may have been the file's own; it moves to one of the room's.
    if (outside.length > 0) onApplied?.()
  }

  return {
    syncNodeToYjs,
    syncLocalEdit,
    syncAllNodesToYjs,
    applyYjsToGraph,
    applyRoom,
    holdBackLoad,
    settleHeldBackLoads,
    loadBeforeRoom,
    dropLayersOutsideRoom,
    settleLoad,
    syncLoadedInstances,
    sendLoad
  }
}
