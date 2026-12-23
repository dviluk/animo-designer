import type { SceneGraph } from '@open-pencil/scene-graph'

import type { LocalEditsPlace } from '@/app/storage/local-store/types'

/**
 * Which version of its stored document a window shows, so that before it joins the document's room
 * it can tell whether the document moved on, and which changes are only this window's.
 */
export interface ShownDocument {
  readonly documentId: string
  /** The storage's revision the window read; null when it isn't known. */
  revision: string | null
  /** The epoch of the room the document was last in, in this window or on this device before it. */
  roomEpoch: number | null
  /** The local revision that holds what the window read or last saved; null when none does. */
  local: number | null
  /**
   * Whether the window read this device's copy with edits that were nowhere else. No room can take
   * them, since nothing recorded which they are.
   */
  readUnsent: boolean
  /** The window's clients in the document's rooms, under which those rooms count its edits. */
  readonly clients: Set<string>
  /** The room the window is in; null outside one. */
  room: ShownRoom | null
  /** Whether the window left its last room with edits of its own that no stored revision held. */
  leftUnsaved: boolean
  /** Whether any of those had not reached the room's relay, which keeps what reaches it. */
  leftUnsent: boolean
}

/** What the room a window is in knows of the window's own edits. */
export interface ShownRoom {
  /** Whether the window made edits no stored revision holds. */
  unsaved: () => boolean
  /** Whether the window made edits since the room's relay last heard it. */
  unsent: () => boolean
  /** Where the edits the window shows are besides it; undefined while the room has not answered. */
  editsIn: () => LocalEditsPlace | undefined
}

const shown = new WeakMap<SceneGraph, ShownDocument>()

/** What is known of `graph` as the stored document `documentId`; null when it is another's. */
export function shownDocument(graph: SceneGraph, documentId: string): ShownDocument | null {
  const known = shown.get(graph)
  return known?.documentId === documentId ? known : null
}

/**
 * Where the edits `graph` shows are besides the window as a save of it to `binding` begins, for a
 * window that leaves its room before the file is built: what that room had, its relay had.
 */
export function editsAtSave(
  graph: SceneGraph,
  binding: { documentId: string } | null
): LocalEditsPlace | undefined {
  const place = binding ? shownDocument(graph, binding.documentId)?.room?.editsIn() : undefined
  return place === 'room' ? 'relay' : place
}

/** Records what is now known of `graph` as the stored document `documentId`, beside the rest. */
export function rememberShown(
  graph: SceneGraph,
  documentId: string,
  known: Partial<Omit<ShownDocument, 'documentId' | 'clients'>>
): ShownDocument {
  const next: ShownDocument = Object.assign(
    shownDocument(graph, documentId) ?? {
      documentId,
      revision: null,
      roomEpoch: null,
      local: null,
      readUnsent: false,
      clients: new Set<string>(),
      room: null,
      leftUnsaved: false,
      leftUnsent: false
    },
    known
  )
  shown.set(graph, next)
  return next
}

/**
 * Records that this device's copy, at `revision`, now holds everything the window shows. Outside a
 * room that is where the window's edits are from now on, and the copy says whether they were sent.
 * The room they were left out of still hasn't got them.
 */
export function rememberSaved(graph: SceneGraph, documentId: string, revision: number): void {
  const { room } = rememberShown(graph, documentId, { local: revision })
  if (!room) rememberShown(graph, documentId, { leftUnsaved: false })
}

/**
 * Records that the window is in the document's room at `roomEpoch`, as `client`. What it read is
 * in the document from then on.
 */
export function enterShownRoom(
  graph: SceneGraph,
  documentId: string,
  { roomEpoch, client, room }: { roomEpoch: number; client: string; room: ShownRoom }
): void {
  rememberShown(graph, documentId, { roomEpoch, room, readUnsent: false }).clients.add(client)
}

/** Records that the window left its document's room, and whether it left edits of its own unsaved. */
export function leaveShownRoom(graph: SceneGraph): void {
  const known = shown.get(graph)
  if (!known?.room) return
  known.leftUnsaved = known.room.unsaved()
  known.leftUnsent = known.room.unsent()
  known.room = null
}
