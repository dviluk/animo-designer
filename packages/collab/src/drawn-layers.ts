import type { SceneGraph } from '@open-pencil/scene-graph'

import type { YNodes } from './shared-tree/fields'
import { pageOf } from './shared-tree/sync'

/**
 * Removes a layer the room does not hold. Those of `created`, layers drawn here, leave it first:
 * for its page, or for the first page the room holds when that goes too. What an instance holds
 * is its component's, never drawn there.
 */
export function removeAroundDrawn(
  graph: SceneGraph,
  ynodes: YNodes,
  layerId: string,
  created: ReadonlySet<string>
) {
  const pageId = pageOf(graph, layerId)
  const home =
    pageId !== undefined && ynodes.has(pageId)
      ? pageId
      : graph.getPages().find((page) => ynodes.has(page.id))?.id
  const moveOut = (id: string, to: string) => {
    if (graph.getNode(id)?.type === 'INSTANCE') return
    for (const child of graph.getChildren(id)) {
      if (created.has(child.id)) graph.reparentNode(child.id, to)
      else moveOut(child.id, to)
    }
  }
  if (created.size > 0 && home !== undefined) moveOut(layerId, home)
  graph.deleteNode(layerId)
}
