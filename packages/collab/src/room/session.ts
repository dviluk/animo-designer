import * as awarenessProtocol from 'y-protocols/awareness'
import * as Y from 'yjs'

import { isAbortError } from '@open-pencil/std/errors'

import { bindDocumentSync, roomDocumentData } from '../document/sync'
import type { CollabEditor } from '../editor'
import { isFileLoadEmpty, type FileLoad } from '../file-pages'
import { bindCollabGraphEvents, createYjsGraphSync, registerYjsObservers } from '../graph-sync'
import type { YRecords } from '../records'
import { trackRoomSaves, type RoomSaves } from '../saves'
import {
  readRoomName,
  readRoot,
  TREE_FORMAT,
  writeRoomName,
  type YNodes
} from '../shared-tree/fields'
import { createLocalEdit, mergeLocalEdit } from '../shared-tree/sync'
import { bindVariableSync } from '../variables'
import { connectCollabRoom, type CollabRoomConnection } from './connection'
import { bindRoomImages, type RoomImageStore } from './images'
import { RELAY_SERVER_PEER } from './protocol'
import type { JoinCollabRoom } from './transport'

/** Edits an editor recorded, to put on top of the room's copy of its document. */
export interface HeldEdits {
  /** The layers the edits added, which stay in the graph while the rest is undone. */
  readonly created: ReadonlySet<string>
  /** Puts what the edits changed, moved, or removed back as it was before them. */
  undo(): void
  /** Puts the edits back over what the graph holds by now, only what each one changed. */
  redo(): void
}

/**
 * What a room needs of the editor that shows its document, beyond what keeps the graph in step:
 * the page it shows, the document's name, and a way to take the room's changes as no edit.
 */
export interface RoomEditor extends CollabEditor {
  /** Applies changes the document already has elsewhere, such as the room's, as no edit. */
  adoptChanges(apply: () => void): void
  /**
   * Records the edits made until the returned function ends the recording, which gives nothing
   * when they changed nothing. A room left before it answered never ends it, so the editor can
   * keep it for the next one. Without it, what is edited while the room is on its way stays here.
   */
  holdEdits?(): () => HeldEdits | null
  /**
   * Whether an edit that takes a while, such as an agent's, is in progress. Undoing it needs the
   * document it started on, so the room's copy takes the document's place only once it has ended.
   */
  isEditing?(): boolean
  /** Calls back each time `isEditing` turned false; returns the unsubscribe. */
  onEditingEnded?(handler: () => void): () => void
  /** The page the editor shows now. */
  readonly currentPageId: string
  switchPage(pageId: string): Promise<void>
  /** The document's name, which sharing gives the room. */
  readonly documentName: string
  /** Shows the room's name as the document's. */
  setDocumentName(name: string): void
  /** Calls back with each name the person gives the document; returns the unsubscribe. */
  onDocumentRenamed(handler: (name: string) => void): () => void
}

/** This device's saved copy of a room, so it opens before anyone else is online. */
export interface RoomSavedCopy {
  whenSynced: Promise<unknown>
  destroy(): unknown
}

export interface CollabRoomOptions {
  roomId: string
  editor: RoomEditor
  joinRoom: JoinCollabRoom
  /** This device's saved copy of the room; without one, the room has only what peers send. */
  openSavedCopy?: (roomId: string, ydoc: Y.Doc) => RoomSavedCopy
  /**
   * The editor already shows the room's document, as a stored document opened before its room
   * was: it counts as having the document until the room says it holds another, and what it
   * takes from the room is no edit of its own, since the room says what is unsaved. What it reads
   * from its file stays here until the room's server has answered, or this editor shared its
   * document: this device's saved copy can be older than what others sent since.
   */
  holdsDocument?: boolean
  /** Where the room keeps its images instead of in its document, as a Cloud room does. */
  images?: { store: RoomImageStore; owner: object }
  /** Whether the document's server keeps its comments, as Cloud does, so the room leaves them out. */
  commentsOnServer?: boolean
  /**
   * Whether this peer is present to the others. Off, it publishes no presence at all, as a
   * document shown inside another site's page watches the room without joining the people in it.
   */
  presence?: boolean
  /** Where failures the room recovers from are reported; the console by default. */
  report?: (message: string, error: unknown) => void
}

/**
 * One room's document kept in step with an editor: its layers, variables, document data, and
 * images, over a transport, with this peer's presence. Who the peer is and what else it shares
 * in presence are the host's, through `awareness`.
 */
export interface CollabRoom {
  readonly roomId: string
  readonly ydoc: Y.Doc
  readonly awareness: awarenessProtocol.Awareness
  readonly connection: CollabRoomConnection
  /** What of the room's document its stored revisions hold. */
  readonly saves: RoomSaves
  /** Whether the room's document has reached the editor, from a peer or the saved copy. */
  hasDocument(): boolean
  /** Whether this device's saved copy of the room has loaded; true at once without one. */
  savedCopyLoaded(): boolean
  /**
   * Whether the room has said what it holds and the editor shows it, so an edit made now is one
   * the room's copy no longer takes the place of. True at once for an editor that joined without
   * a document.
   */
  settled(): boolean
  /** Follow `hasDocument`, `savedCopyLoaded` and `settled` changing; returns the unsubscribe. */
  onChange(handler: () => void): () => void
  /** Follow everyone's presence changing, peers leaving included; returns the unsubscribe. */
  onPresenceChange(handler: () => void): () => void
  /**
   * Writes the editor's whole document into the room and makes its root the room's. With `stored`
   * the document is the stored revision, whose copy is no edit; what was edited since still counts.
   */
  shareDocument(options?: { stored?: boolean }): void
  /** Whether the room holds a document yet, from any peer. */
  roomHasDocument(): boolean
  /** Leaves the room and releases its connection, presence, and saved-copy handle. */
  dispose(): void
}

const NO_SAVED_COPY: RoomSavedCopy = { whenSynced: Promise.resolve(), destroy: () => undefined }

/**
 * Moves the editor to one of the room's pages when the page it shows is gone, as after a peer
 * deleted it or the editor dropped its file's own pages for the room's.
 */
export function followRoomPages(
  editor: Pick<RoomEditor, 'graph' | 'currentPageId' | 'switchPage'>,
  report: (message: string, error: unknown) => void
): () => void {
  let pending: string | undefined
  return () => {
    const pages = editor.graph.getPages()
    if (pages.length === 0 || pages.some((page) => page.id === editor.currentPageId)) return
    const pageId = pages[0].id
    if (pending === pageId) return
    pending = pageId
    void editor
      .switchPage(pageId)
      .catch((error: unknown) => {
        if (isAbortError(error)) return
        report('Failed to switch to a synced page', error)
      })
      .finally(() => {
        if (pending === pageId) pending = undefined
      })
  }
}

export function openCollabRoom({
  roomId,
  editor,
  joinRoom,
  openSavedCopy,
  holdsDocument = false,
  images,
  commentsOnServer = false,
  presence = true,
  report = (message, error) => console.error(`[Collab] ${message}:`, error)
}: CollabRoomOptions): CollabRoom {
  const ydoc = new Y.Doc()
  const awareness = new awarenessProtocol.Awareness(ydoc)
  const ynodes: YNodes = ydoc.getMap('nodes')
  const yimages = ydoc.getMap<Uint8Array>('images')
  const roomImages = images
    ? bindRoomImages({
        ydoc,
        yimages,
        yrefs: ydoc.getMap<string>('imageRefs'),
        editor,
        owner: images.owner,
        images: images.store,
        report
      })
    : null
  const meta = ydoc.getMap<unknown>('meta')
  const yvariables: YRecords = ydoc.getMap('variables')
  const ycollections: YRecords = ydoc.getMap('collections')
  const documentData = roomDocumentData(ydoc)
  const persistence = openSavedCopy?.(roomId, ydoc) ?? NO_SAVED_COPY
  const saves = trackRoomSaves(ydoc, [
    meta,
    ynodes,
    yimages,
    yvariables,
    ycollections,
    documentData.entries,
    documentData.threads,
    documentData.libraries,
    documentData.settings
  ])
  /** The root of the document the editor held before following the room, which may replace it. */
  const ownRootId = editor.graph.rootId
  let suppressYjsEvents = false
  let suppressGraphSync = false
  const adopt = (apply: () => void) => (holdsDocument ? editor.adoptChanges(apply) : apply())
  /**
   * Applies what the room brings as the room's: outside any edit in progress, with this editor's
   * graph sync off, so it is neither written back nor counted as this editor's edit, nor undone
   * with one, and adopted by an editor that holds the document.
   */
  function takeFromRoom(apply: () => void) {
    const suppressed = suppressGraphSync
    suppressGraphSync = true
    try {
      editor.graph.runOutsideEdits(() => adopt(apply))
    } finally {
      suppressGraphSync = suppressed
    }
  }
  /** `takeFromRoom` for layers, which hold what their peers' edits derived already. */
  const takeLayers = (apply: () => void) =>
    editor.graph.applyPeerChangesDuring(() => takeFromRoom(apply))
  const documentSync = bindDocumentSync({
    editor,
    ydoc,
    data: documentData,
    meta,
    comments: !commentsOnServer,
    takeFromRoom
  })

  const changeHandlers = new Set<() => void>()
  const presenceHandlers = new Set<() => void>()
  const changed = () => {
    for (const handler of changeHandlers) handler()
  }
  const presenceChanged = () => {
    for (const handler of presenceHandlers) handler()
  }

  // An editor that holds the document shows it from the start; the room's would replace it.
  let hasDocument = holdsDocument
  let savedCopyLoaded = openSavedCopy === undefined
  /** Whether the editor shows the room's document; one that holds its own gives way to it once. */
  let followsRoom = !holdsDocument
  /** Whether the room's server has said what the room holds, or this editor's document became it. */
  let answered = !holdsDocument
  /** Whether what the room holds is known, from its server or from this device's saved copy. */
  let roomKnown = !holdsDocument
  /** Ends the recording of what the person edits while the room is on its way. */
  let stopHolding = holdsDocument ? editor.holdEdits?.() : undefined
  let disposed = false

  const sync = createYjsGraphSync({
    getEditor: () => editor,
    getYdoc: () => (disposed ? null : ydoc),
    getYnodes: () => (disposed ? null : ynodes),
    getYimages: () => (disposed ? null : yimages),
    shareImage: roomImages ? (name, bytes) => roomImages.share(name, bytes) : undefined,
    setSuppressYjsEvents: (value) => {
      suppressYjsEvents = value
    },
    onApplied: followRoomPages(editor, report)
  })

  function takeHeldEdits(): HeldEdits | null {
    const edits = stopHolding?.() ?? null
    stopHolding = undefined
    return edits
  }

  /**
   * Gives the room's copy of the document the place of the file's. What the person edited while
   * the room was on its way comes off first and goes back on top, so the room gets what those
   * edits changed and keeps the rest of what its peers did to the same layers.
   */
  function followRoom() {
    const held = takeHeldEdits()
    const edits = editor.isReadOnly() ? null : held
    takeLayers(() => {
      edits?.undo()
      sync.applyRoom()
    })
    // A page shown before the room opened reaches it as one shown later does.
    const shown = sync.loadBeforeRoom(edits?.created)
    if (!isFileLoadEmpty(shown)) sync.holdBackLoad(shown)
    settleHeldBackLoads(edits?.created)
    takeFromRoom(() => sync.dropLayersOutsideRoom(ownRootId, edits?.created))
    if (edits) sendEdits(edits)
  }

  /** Puts recorded edits back over the room's document and sends them to it as one edit. */
  function sendEdits(edits: HeldEdits) {
    const edit = createLocalEdit()
    const stopCollecting = bindCollabGraphEvents({
      editor,
      getYdoc: () => ydoc,
      getYnodes: () => ynodes,
      getSuppressGraphSync: () => false,
      syncLocalEdit: (redone) => mergeLocalEdit(edit, redone)
    })
    // The document already counts them as edits, from when the person made them, and they hold
    // what they derived.
    takeLayers(() => edits.redo())
    stopCollecting()
    for (const id of edits.created) {
      edit.changed.add(id)
      edit.placed.add(id)
    }
    sync.syncLocalEdit(edit)
  }

  /**
   * Settles a load from the editor's file with the room, and sends what the room lacks. `created`
   * are layers drawn here, which stay when what they were drawn in goes. Until the room's server
   * has answered the load waits: what this device's saved copy lacks, others may have sent and
   * changed since, and the file's copy sent beside theirs could take its place.
   */
  function syncFileLoad(load: FileLoad, created?: ReadonlySet<string>) {
    if (!answered || !followsRoom) {
      sync.holdBackLoad(load)
      return
    }
    const settled: { outcome: ReturnType<typeof sync.settleLoad> } = { outcome: null }
    // The room's copy is no edit in progress here, such as an agent's that awaits a call.
    takeLayers(() => {
      settled.outcome = sync.settleLoad(load, created)
    })
    if (!settled.outcome) return
    sync.syncLoadedInstances(settled.outcome)
    // A read-only peer settles the load for itself and sends none of it.
    if (!editor.isReadOnly()) sync.sendLoad(settled.outcome)
  }

  function settleHeldBackLoads(created?: ReadonlySet<string>) {
    if (!answered || !followsRoom) return
    sync.settleHeldBackLoads((load) => syncFileLoad(load, created))
  }

  /** Runs `apply` with this editor's graph sync on, though the room's changes are being applied. */
  function withGraphSync(apply: () => void) {
    const suppressed = suppressGraphSync
    suppressGraphSync = false
    try {
      apply()
    } finally {
      suppressGraphSync = suppressed
    }
  }

  function refreshDocument() {
    if (disposed) return
    const rootId = readRoot(meta)
    const had = hasDocument
    const followed = followsRoom
    // The room's root can come before its layers, and the editor needs both.
    if (!followsRoom && roomKnown && rootId !== undefined && ynodes.has(rootId)) {
      if (editor.isEditing?.() !== true) {
        followsRoom = true
        withGraphSync(followRoom)
      }
    }
    hasDocument = rootId === undefined ? holdsDocument : editor.graph.rootId === rootId
    if (hasDocument && followsRoom) documentSync.follow()
    // Newcomers wait for someone who has the file, so peers say whether they do.
    if (presence && awareness.getLocalState()?.hasFile !== hasDocument) {
      awareness.setLocalStateField('hasFile', hasDocument)
    }
    const name = readRoomName(meta)
    if (hasDocument && followsRoom && name) editor.setDocumentName(name)
    if (had !== hasDocument || followed !== followsRoom) changed()
  }

  /** Takes in what the room holds, now that its server has said so. */
  function takeAnswer() {
    answered = true
    roomKnown = true
    refreshDocument()
    // An editor that followed this device's saved copy has its file's pages still to settle.
    withGraphSync(settleHeldBackLoads)
    changed()
  }

  const unregisterYjsObservers = registerYjsObservers({
    editor,
    ynodes,
    yimages,
    hasImageRef: roomImages ? (name) => roomImages.hasRef(name) : undefined,
    getSuppressYjsEvents: () => suppressYjsEvents,
    setSuppressGraphSync: (value) => {
      suppressGraphSync = value
    },
    applyYjsToGraph: (events) => {
      // An editor that doesn't follow the room yet takes all of it at once when it does.
      if (followsRoom) adopt(() => sync.applyYjsToGraph(events))
      refreshDocument()
    }
  })
  meta.observe(refreshDocument)
  // A rename reaches the room once the editor shows the room's copy; before that the room's name
  // wins, as the room's other document data does when the editor starts following it.
  const stopName = editor.onDocumentRenamed((name) => {
    if (disposed || editor.isReadOnly() || !hasDocument) return
    if (readRoot(meta) !== editor.graph.rootId || name === readRoomName(meta)) return
    writeRoomName(meta, name)
  })
  awareness.on('change', presenceChanged)

  const connection = connectCollabRoom({
    roomId,
    ydoc,
    awareness,
    updatePeersList: presenceChanged,
    joinRoom
  })
  if (presence) awareness.setLocalStateField('treeFormat', TREE_FORMAT)
  else awareness.setLocalState(null)
  // In a room with a server only its answer says what the room holds; a peer's is what that peer
  // has. In one without, a peer that answers is all there is to ask.
  let hasServer = false
  const stopJoins = connection.onPeerJoin((peerId) => {
    if (peerId === RELAY_SERVER_PEER) hasServer = true
  })
  // First of the handlers, so the others find the editor showing what the room holds.
  const stopAnswer = connection.onSynced((peerId) => {
    if (!answered && (!hasServer || peerId === RELAY_SERVER_PEER)) takeAnswer()
  })
  const stopEditing = holdsDocument ? editor.onEditingEnded?.(refreshDocument) : undefined

  void persistence.whenSynced.then(() => {
    if (disposed) return undefined
    savedCopyLoaded = true
    if (readRoot(meta) !== undefined) roomKnown = true
    refreshDocument()
    changed()
    return undefined
  })

  const variableSync = bindVariableSync({ editor, ydoc, yvariables, ycollections })
  const unbindGraphEvents = bindCollabGraphEvents({
    editor,
    getYdoc: () => (disposed ? null : ydoc),
    getYnodes: () => (disposed ? null : ynodes),
    getSuppressGraphSync: () => suppressGraphSync,
    // An edit of a document the room's is still to replace goes with the held edits, or stays.
    syncLocalEdit: (edit, stored) => {
      if (followsRoom) sync.syncLocalEdit(edit, stored)
    },
    syncFileLoad
  })

  return {
    roomId,
    ydoc,
    awareness,
    connection,
    saves,
    hasDocument: () => hasDocument,
    savedCopyLoaded: () => savedCopyLoaded,
    settled: () => answered && (followsRoom || readRoot(meta) === undefined),
    onChange(handler) {
      changeHandlers.add(handler)
      return () => changeHandlers.delete(handler)
    },
    onPresenceChange(handler) {
      presenceHandlers.add(handler)
      return () => presenceHandlers.delete(handler)
    },
    shareDocument({ stored = false } = {}) {
      // The room gets the file's copy and then the person's edits, which stay on top of another
      // peer's copy should it take the place of this one. An edit in progress goes in the copy: undoing
      // it needs the document it started on.
      const held = takeHeldEdits()
      const edits = editor.isEditing?.() === true ? null : held
      if (edits) takeLayers(() => edits.undo())
      const fill = () => {
        // Before the root is claimed, which makes the editor follow the room's document data.
        documentSync.share()
        // The document the room now holds is the one the editor shows.
        answered = true
        roomKnown = true
        followsRoom = true
        sync.syncAllNodesToYjs()
        variableSync.share()
        writeRoomName(meta, editor.documentName)
      }
      const holdsAnEdit = held !== null && edits === null
      if (stored && !holdsAnEdit) saves.sendStored(fill)
      else fill()
      if (edits) sendEdits(edits)
      refreshDocument()
      changed()
    },
    roomHasDocument: () => readRoot(meta) !== undefined,
    dispose() {
      if (disposed) return
      stopName()
      stopJoins()
      stopAnswer()
      stopEditing?.()
      // Unbinding writes an edit still waiting to be sent, so it runs while the room is open.
      unbindGraphEvents()
      variableSync.dispose()
      documentSync.dispose()
      roomImages?.dispose()
      disposed = true
      meta.unobserve(refreshDocument)
      unregisterYjsObservers()
      saves.dispose()
      // Destroying the awareness can emit a last change; nothing here should react to it.
      awareness.off('change', presenceChanged)
      changeHandlers.clear()
      presenceHandlers.clear()
      void connection.room.leave()
      awareness.destroy()
      void persistence.destroy()
      ydoc.destroy()
    }
  }
}
