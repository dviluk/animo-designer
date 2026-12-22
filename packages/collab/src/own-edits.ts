import { pick, union } from 'es-toolkit'
import * as Y from 'yjs'

import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'

import { SPEC_SOURCE_FIELD } from './node/text'
import { ORDER_KEY_FIELD, PAGE_FIELD, PARENTS_FIELD, type YNodes } from './shared-tree/fields'
import { createLocalEdit, type LocalEdit } from './shared-tree/sync'

/** Fields of a layer's map that hold a type of their own, which changes without the layer's map changing. */
const NESTED_FIELDS = [PARENTS_FIELD, SPEC_SOURCE_FIELD]

/** What was edited here on one layer, as the graph held it before another copy of the layer came. */
export interface KeptEdit {
  id: string
  fields: Partial<SceneNode>
  /** Where the layer was put, when it was moved or reordered. */
  place: { parentId: string; index: number } | null
}

/**
 * Whether the room's copy of a layer was written without its writer having seen `lost`, as when two
 * peers each sent the layer. A layer deleted and brought back was written after it instead.
 */
function writtenBeside(ynodes: YNodes, id: string, lost: Y.Map<unknown>): boolean {
  const store = ynodes.doc?.store
  if (!store) return false
  let item: Y.Item | Y.GC | undefined = ynodes._map.get(id)
  while (item instanceof Y.Item) {
    if (item === lost._item) return false
    if (item.origin === null) return true
    item = Y.getItem(store, item.origin)
  }
  return false
}

/**
 * The fields edited here on each layer, to put back when the layer's copy loses its place. Two peers
 * can send one layer before either holds the other's copy: two windows that fill one empty room, or
 * that both show a page the room lacks. The room keeps one copy, and what was edited in the other
 * would go with it.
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

  function keep(graph: SceneGraph, id: string): KeptEdit | null {
    const fields = edited.get(id)
    const node = graph.getNode(id)
    if (!fields || !node) return null
    const moved = fields.has(PARENTS_FIELD) || fields.has(ORDER_KEY_FIELD)
    const parent = moved && node.parentId ? graph.getNode(node.parentId) : undefined
    const own = new Set(fields)
    for (const key of [PARENTS_FIELD, ORDER_KEY_FIELD, PAGE_FIELD]) own.delete(key)
    if (own.delete(SPEC_SOURCE_FIELD)) own.add('pluginData')
    const kept = pick(node, [...own] as (keyof SceneNode)[])
    // The graph marks edited fields in place.
    if (kept.source) kept.source = { ...kept.source }
    return {
      id,
      fields: kept,
      place: parent ? { parentId: parent.id, index: parent.childIds.indexOf(id) } : null
    }
  }

  /**
   * What was edited here on the layers whose copy from here loses its place in `events`, changes of
   * the room's layers. Call before the graph takes them.
   */
  function lostIn(
    events: Y.YEvent<Y.Map<unknown>>[],
    graph: SceneGraph,
    ynodes: YNodes
  ): KeptEdit[] {
    const lost: KeptEdit[] = []
    for (const event of events) {
      if (event.target !== ynodes) continue
      for (const [id, { action, oldValue }] of event.changes.keys) {
        if (action !== 'update' || !edited.has(id) || !(oldValue instanceof Y.Map)) continue
        if (!writtenBeside(ynodes, id, oldValue)) continue
        const kept = keep(graph, id)
        if (kept) lost.push(kept)
      }
    }
    return lost.toSorted((a, b) => (a.place?.index ?? 0) - (b.place?.index ?? 0))
  }

  return { record, lostIn }
}

/**
 * Puts what was edited here on top of the copies that took the place of this peer's, which the graph
 * shows by now. Returns it as an edit to send.
 */
export function putBack(graph: SceneGraph, lost: readonly KeptEdit[]): LocalEdit {
  const edit = createLocalEdit()
  for (const { id, fields, place } of lost) {
    const node = graph.getNode(id)
    if (!node) continue
    if (fields.source) {
      // A save writes the fields marked edited, so the other copy's marks stay beside those made here.
      const editedFields = union(node.source.editedFields, fields.source.editedFields)
      fields.source = { ...fields.source, editedFields }
    }
    graph.updateNode(id, fields)
    edit.changed.add(id)
    if (!place) continue
    if (node.parentId) edit.previousParents.add(node.parentId)
    graph.insertChildAt(id, place.parentId, place.index)
    edit.placed.add(id)
  }
  return edit
}
