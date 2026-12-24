import { spyOn } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'

import * as htmlImporter from '@/app/document/io/importer'

const { loadHTMLImporter } = htmlImporter

/** What the HTML these tests preview becomes: a page with one frame on it. */
export function writtenDocument(): SceneGraph {
  const graph = new SceneGraph()
  const [page] = graph.getPages()
  graph.updateNode(page.id, { name: 'Code preview' })
  graph.createNode('FRAME', page.id, { name: 'Written', width: 20, height: 20 })
  return graph
}

/**
 * Has every HTML/CSS preview show `writtenDocument`, since only a browser lays HTML out; `ready`
 * is what each one waits for first.
 */
export function stubHTMLImporter(ready: Promise<unknown> = Promise.resolve()): void {
  spyOn(htmlImporter, 'loadHTMLImporter').mockImplementation(async () => ({
    ...(await loadHTMLImporter()),
    browserHTMLToDesignDocument: async () => ({ type: 'document', children: [] }),
    sceneGraphFromStyledHTML: async () => {
      await ready
      return writtenDocument()
    }
  }))
}
