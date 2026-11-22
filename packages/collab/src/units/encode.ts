import { isPlainObject, omit } from 'es-toolkit'
import * as Y from 'yjs'

import {
  derivedClientId,
  type DocumentColorSpace,
  type DocumentKind,
  type EnabledLibraryBinding,
  type PluginDataEntry,
  type SceneNode,
  type Variable,
  type VariableCollection
} from '@open-pencil/scene-graph'
import { fractionalPosition } from '@open-pencil/scene-graph/order-keys'

import {
  COLOR_SPACE_KEY,
  documentEntries,
  KIND_KEY,
  roomDocumentData,
  type YDocumentData
} from '../document/sync'
import { DOCUMENT_NODE_FIELDS, encodeNodeForYjs } from '../node-codec'
import { writeRecord } from '../records'
import {
  treeMeta,
  writeOrderKey,
  writePage,
  writeParentEntry,
  writeRootEntries
} from '../shared-tree/fields'
import { BY_MODE } from '../variables'
import { UNIT_FORMAT, UNIT_FORMAT_KEY } from './format'

/** Where the file puts a layer: its parent, its index among all that parent's saved children, and its page. */
export interface UnitPlacement {
  parentId: string | null
  index: number
  pageId: string | null
}

/** What a document holds outside its layers and variables, as its file sets it. */
export interface UnitDocumentSettings {
  libraries: ReadonlyMap<string, EnabledLibraryBinding>
  colorSpace: DocumentColorSpace | undefined
  kind: DocumentKind | undefined
}

/** One unit of a stored file, as the file alone builds it. */
export interface UnitContent {
  layers: readonly SceneNode[]
  /** Where the file puts each layer, by layer id. */
  placements: ReadonlyMap<string, UnitPlacement>
  variables: readonly Variable[]
  collections: readonly VariableCollection[]
  /** The document's own settings, for the document's unit only. */
  documentSettings: UnitDocumentSettings | null
}

export interface EncodedUnit {
  /** A Yjs update, in the V2 encoding the room's connection sends. */
  update: Uint8Array
  /** The client the update is written under, derived from its content. */
  clientId: number
}

/** The client a unit is written under first, to derive its own from those bytes. */
const PLACEHOLDER_CLIENT = 1

/**
 * Encodes a unit so the same unit from the same file is the same bytes in every window, whatever
 * that window loaded, edited or saved before:
 * - layers in id order, each layer's fields in key order, at every depth;
 * - the tree's fields from the file alone: each parent entry at counter 0, so any move wins over
 *   it, the layer's index among all its parent's saved children as its order key, with no random
 *   suffix, since its siblings may be in other units, and the file's page; no move clock;
 * - the document's unit also holds the variables, their collections and the document data a room
 *   shares, comment threads aside, which the server keeps, each in id and key order, and its own
 *   meta entries: the room's root, the tree format and the unit format, so a room's formats are
 *   read from the room alone;
 * - `meta`, entries the caller puts in the room's meta with the unit, in key order; the document
 *   unit's own entries win over them.
 *
 * It is written once under a placeholder client; those bytes give the unit's own client, above
 * every random one, and it is written again under it, so two windows writing it write one client's
 * items, which Yjs takes as one.
 */
export function encodeUnit(
  content: UnitContent,
  meta: Readonly<Record<string, unknown>> = {}
): EncodedUnit {
  const root = content.layers.find((layer) => content.placements.get(layer.id)?.parentId === null)
  const entries =
    content.documentSettings && root
      ? { ...meta, ...treeMeta(root.id), [UNIT_FORMAT_KEY]: UNIT_FORMAT }
      : meta
  const clientId = derivedClientId(encodeUnder(PLACEHOLDER_CLIENT, content, entries, root))
  return { update: encodeUnder(clientId, content, entries, root), clientId }
}

function encodeUnder(
  clientId: number,
  content: UnitContent,
  meta: Readonly<Record<string, unknown>>,
  root: SceneNode | undefined
): Uint8Array {
  const ydoc = new Y.Doc()
  ydoc.clientID = clientId
  ydoc.transact(() => {
    writeRecord(ydoc.getMap('meta'), canonical(meta))
    writeLayers(ydoc.getMap('nodes'), content)
    writeRecords(ydoc.getMap('collections'), content.collections)
    writeRecords(ydoc.getMap('variables'), content.variables, BY_MODE)
    if (content.documentSettings) {
      writeDocument(roomDocumentData(ydoc), content.documentSettings, root?.pluginData ?? [])
    }
  })
  const update = Y.encodeStateAsUpdateV2(ydoc)
  ydoc.destroy()
  return update
}

function writeLayers(ynodes: Y.Map<Y.Map<unknown>>, { layers, placements }: UnitContent): void {
  for (const layer of byId(layers)) {
    const placement = placements.get(layer.id)
    if (!placement) throw new Error(`The unit has no placement for the layer ${layer.id}`)
    const { parentId, index, pageId } = placement
    const ynode = new Y.Map<unknown>()
    ynodes.set(layer.id, ynode)
    const fields = encodeNodeForYjs(layer)
    // The document node's plugin data travels in the room's document data, as Share writes it.
    writeRecord(ynode, canonical(parentId === null ? omit(fields, DOCUMENT_NODE_FIELDS) : fields))
    if (parentId === null) {
      writeRootEntries(ynode)
      continue
    }
    writeParentEntry(ynode, parentId, 0)
    writeOrderKey(ynode, fractionalPosition(index))
    if (pageId !== null) writePage(ynode, pageId)
  }
}

function writeRecords(
  target: Y.Map<Y.Map<unknown>>,
  records: readonly { id: string }[],
  nested?: ReadonlySet<string>
): void {
  for (const record of byId(records)) {
    const ymap = new Y.Map<unknown>()
    target.set(record.id, ymap)
    writeRecord(ymap, canonical(record), { nested })
  }
}

/** The room's document data, as `bindDocumentSync`'s share writes it, without comment threads. */
function writeDocument(
  data: YDocumentData,
  settings: UnitDocumentSettings,
  pluginData: readonly PluginDataEntry[]
): void {
  for (const [id, entry] of byKey(documentEntries(pluginData))) {
    const ymap = new Y.Map<unknown>()
    data.entries.set(id, ymap)
    writeRecord(ymap, canonical(entry))
  }
  for (const [id, binding] of byKey(settings.libraries)) {
    const ymap = new Y.Map<unknown>()
    data.libraries.set(id, ymap)
    writeRecord(ymap, canonical(binding))
  }
  if (settings.colorSpace !== undefined) data.settings.set(COLOR_SPACE_KEY, settings.colorSpace)
  if (settings.kind !== undefined) data.settings.set(KIND_KEY, settings.kind)
}

/** Ids and keys compare by code unit, which no locale changes. */
const byCodeUnits = (first: string, second: string) =>
  Number(first > second) - Number(first < second)

function byId<T extends { id: string }>(items: readonly T[]): T[] {
  return items.toSorted((first, second) => byCodeUnits(first.id, second.id))
}

/** A map's entries in key order. */
function byKey<T>(map: ReadonlyMap<string, T>): [string, T][] {
  return [...map].toSorted(([first], [second]) => byCodeUnits(first, second))
}

/** A copy of `record` whose plain objects list their keys in order, at every depth. */
function canonical(record: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record)
      .toSorted(([first], [second]) => byCodeUnits(first, second))
      .map(([key, value]) => [key, sortKeys(value)])
  )
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  return isPlainObject(value) ? canonical(value) : value
}
