import { intersection, isEmptyObject, isEqual, pick, pickBy, union } from 'es-toolkit'
import * as Y from 'yjs'

import type { SceneGraph, SceneNode, SourceMetadata } from '@open-pencil/scene-graph'

import { decodeNodeFromYjs } from './node/codec'
import { SPEC_SOURCE_FIELD } from './node/text'
import { ORDER_KEY_FIELD, PAGE_FIELD, PARENTS_FIELD, type YNodes } from './shared-tree/fields'
import { createLocalEdit, type LocalEdit } from './shared-tree/sync'

/** Fields of a layer's map that hold a type of their own, which changes without the layer's map changing. */
const NESTED_FIELDS = [PARENTS_FIELD, SPEC_SOURCE_FIELD]
const TREE_FIELDS = [PARENTS_FIELD, ORDER_KEY_FIELD, PAGE_FIELD]
/** The layer's field that holds its marks of edited fields, all of them in one value. */
const SOURCE_FIELD = 'source'

/** What was edited here on one layer and the room no longer holds. */
export interface KeptEdit {
  id: string
  fields: Partial<SceneNode>
  /** Where the layer was put, when it was moved or reordered. */
  place: { parentId: string; index: number } | null
}

/**
 * Whether the value `event` brought to `key` was written without its writer having seen the one it
 * replaced, as when two peers write at the same moment. A layer deleted and brought back, or a mark
 * an undo cleared, was written after it instead.
 */
function writtenBeside(event: Y.YEvent<Y.Map<unknown>>, key: string): boolean {
  const store = event.target.doc?.store
  let item: Y.Item | Y.GC | undefined = event.target._map.get(key)
  let replaced = item instanceof Y.Item ? item.left : null
  while (replaced && event.adds(replaced)) replaced = replaced.left
  if (!store || !replaced) return false
  while (item instanceof Y.Item) {
    if (item === replaced) return false
    if (item.origin === null) return true
    item = Y.getItem(store, item.origin)
  }
  return false
}

/** Whether the layer was moved or reordered since this copy of it was sent. */
function placedSince(ynode: Y.Map<unknown>): boolean {
  const parents = ynode.get(PARENTS_FIELD)
  const orderKey = ynode._map.get(ORDER_KEY_FIELD)
  return (parents instanceof Y.Map && parents.size > 1) || (orderKey?.origin ?? null) !== null
}

const withMarks = (source: SourceMetadata, marks: readonly string[]): SourceMetadata => ({
  ...source,
  editedFields: union(source.editedFields, marks)
})

/**
 * What was edited here on each layer, to put back when the room drops it for what another peer wrote
 * at the same moment. That happens to a whole layer when two peers each send it: two windows that
 * fill one empty room, or that both show a page the room lacks. And it happens to a layer's marks of
 * edited fields, which travel as one value: a save writes an unmarked field as the file has it.
 */
export function createOwnEdits() {
  const edited = new Map<string, Set<string>>()

  /** Notes what an edit made here wrote on `layerIds`. Call at the end of its transaction. */
  function record(transaction: Y.Transaction, ynodes: YNodes, layerIds: Iterable<string>) {
    const changed: ReadonlyMap<unknown, ReadonlySet<string | null>> = transaction.changed
    const sent = changed.get(ynodes)
    for (const id of layerIds) {
      const ynode = ynodes.get(id)
      // A layer this edit drew is in no other copy.
      if (!ynode || sent?.has(id)) continue
      const fields = edited.get(id) ?? new Set<string>()
      for (const key of changed.get(ynode) ?? []) if (key !== null) fields.add(key)
      for (const key of NESTED_FIELDS) if (changed.has(ynode.get(key))) fields.add(key)
      if (fields.size > 0) edited.set(id, fields)
    }
  }

  /** The fields edited here on a layer, as the graph names them. */
  function ownFields(id: string): string[] {
    const own = new Set(edited.get(id))
    for (const key of TREE_FIELDS) own.delete(key)
    if (own.delete(SPEC_SOURCE_FIELD)) own.add('pluginData')
    return [...own]
  }

  /**
   * What of a layer edited here the other peer's copy, `ynode`, lacks. What was edited in that copy
   * too stands: it was edited at the same moment, or by someone who had seen the edit made here.
   */
  function lacking(node: SceneNode, ynode: Y.Map<unknown>, graph: SceneGraph): KeptEdit {
    const other = decodeNodeFromYjs(ynode)
    const own = ownFields(node.id)
    const theirs = other.source?.editedFields ?? []
    const kept = pick(node, own.filter((field) => !theirs.includes(field)) as (keyof SceneNode)[])
    const marks = intersection(node.source.editedFields, own)
    // Beside its marks, a layer's source holds what the file said of it, which an edit can clear.
    const source = theirs.length > 0 && other.source ? other.source : node.source
    if (own.includes(SOURCE_FIELD))
      kept.source = withMarks({ ...source, editedFields: theirs }, marks)
    const placed = edited.get(node.id)
    const moved = placed?.has(PARENTS_FIELD) === true || placed?.has(ORDER_KEY_FIELD) === true
    const parent =
      moved && node.parentId && !placedSince(ynode) ? graph.getNode(node.parentId) : undefined
    return {
      id: node.id,
      fields: pickBy(kept, (value, field) => !isEqual(value, other[field])),
      place: parent ? { parentId: parent.id, index: parent.childIds.indexOf(node.id) } : null
    }
  }

  /** The marks made here on a layer whose map took another peer's in their place. */
  function unmarked(node: SceneNode, ynode: Y.Map<unknown>): KeptEdit | null {
    const { source } = decodeNodeFromYjs(ynode)
    if (!source) return null
    const marked = withMarks(source, intersection(node.source.editedFields, ownFields(node.id)))
    if (marked.editedFields.length === source.editedFields.length) return null
    return { id: node.id, fields: { source: marked }, place: null }
  }

  /**
   * What was edited here that `events`, changes of the room's layers, drop. Call before the graph
   * takes them.
   */
  function lostIn(
    events: Y.YEvent<Y.Map<unknown>>[],
    graph: SceneGraph,
    ynodes: YNodes
  ): KeptEdit[] {
    const lost: KeptEdit[] = []
    for (const event of events) {
      const isCopy = event.target === ynodes
      if (!isCopy && event.path.length > 1) continue
      for (const id of isCopy ? event.changes.keys.keys() : event.path) {
        if (typeof id !== 'string' || !edited.has(id)) continue
        const key = isCopy ? id : SOURCE_FIELD
        if (event.changes.keys.get(key)?.action !== 'update' || !writtenBeside(event, key)) continue
        const node = graph.getNode(id)
        const ynode = ynodes.get(id)
        if (!node || !ynode) continue
        const kept = isCopy ? lacking(node, ynode, graph) : unmarked(node, ynode)
        if (kept && (kept.place || !isEmptyObject(kept.fields))) lost.push(kept)
      }
    }
    return lost.toSorted((a, b) => (a.place?.index ?? 0) - (b.place?.index ?? 0))
  }

  return { record, lostIn }
}

/**
 * Puts what was edited here on top of what took its place, which the graph shows by now. Returns it
 * as an edit to send.
 */
export function putBack(graph: SceneGraph, lost: readonly KeptEdit[]): LocalEdit {
  const edit = createLocalEdit()
  for (const { id, fields, place } of lost) {
    const node = graph.getNode(id)
    if (!node) continue
    graph.updateNode(id, { source: node.source, ...fields })
    edit.changed.add(id)
    if (!place) continue
    if (node.parentId) edit.previousParents.add(node.parentId)
    graph.insertChildAt(id, place.parentId, place.index)
    edit.placed.add(id)
  }
  return edit
}
