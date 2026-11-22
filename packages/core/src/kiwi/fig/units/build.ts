import { createFigDocumentSession, DOCUMENT_UNIT, type FileUnits } from '@open-pencil/fig'
import type { SceneNode, Variable, VariableCollection } from '@open-pencil/scene-graph'

import { readerSessionOptions, type FigReaderDiagnostic } from '#core/kiwi/fig/session/options'

/** One unit of a file as the file alone builds it. */
export interface FigUnitBuild {
  key: string
  /** The unit's layers, each as its record made it. */
  layers: SceneNode[]
  /** The document's variables and their collections; empty for any other unit. */
  variables: Variable[]
  collections: VariableCollection[]
}

/** A definition below the holder, whose load builds the holder as one of its containers. */
function definitionBelow(units: FileUnits, holder: string): string | undefined {
  const below = (unit: string, seen: Set<string>): boolean => {
    if (seen.has(unit)) return false
    seen.add(unit)
    return [...(units.parents.get(unit) ?? [])].some(
      (parent) => parent === holder || (parent.startsWith('holder:') && below(parent, seen))
    )
  }
  for (const unit of units.parents.keys()) {
    if (unit.startsWith('component:') && below(unit, new Set()))
      return unit.slice('component:'.length)
  }
  return undefined
}

/**
 * Builds one unit from the file's bytes alone, in a session of its own that is dropped after: a
 * fresh graph, nothing edited, nothing from a room, no layout and no instance syncs. The session
 * loads only the unit's closure: the unit and the definitions its instances need, as the file has
 * them, so the same file gives the same unit on any thread, whatever a window did before.
 */
export function buildFigUnitFromFile(bytes: ArrayBuffer, key: string): FigUnitBuild {
  const diagnostics: FigReaderDiagnostic[] = []
  const session = createFigDocumentSession(bytes, readerSessionOptions(diagnostics))
  const units = session.units()
  if (!units.parents.has(key)) throw new Error(`The file has no unit ${key}`)
  const [kind, id] =
    key === DOCUMENT_UNIT
      ? [DOCUMENT_UNIT, '']
      : [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
  if (kind === 'page') session.loadPage(id)
  else if (kind === 'component') session.loadComponents([id])
  else if (kind === 'holder') {
    const definition = definitionBelow(units, key)
    if (!definition) throw new Error(`The holder ${id} holds no definition`)
    session.loadComponents([definition])
  } else {
    // Its styles and brushes live on the internal canvas.
    for (const page of session.pages) if (page.internalOnly) session.loadPage(page.id)
  }
  const { graph } = session
  const build: FigUnitBuild = { key, layers: [], variables: [], collections: [] }
  for (const [recordId, unit] of units.units) {
    if (unit !== key) continue
    const layer = graph.getNode(recordId)
    const variable = layer ? undefined : graph.variables.get(recordId)
    const collection = layer || variable ? undefined : graph.variableCollections.get(recordId)
    if (layer) build.layers.push(layer)
    else if (variable) build.variables.push(variable)
    else if (collection) build.collections.push(collection)
    else throw new Error(`The build of ${key} made nothing for the record ${recordId}`)
  }
  return build
}
