import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { guidToString } from '@open-pencil/kiwi/fig/guid'

/** The document's unit: the root, the pages, and the document's own data. */
export const DOCUMENT_UNIT = 'document'

/**
 * Which unit each stored layer of a file is in, by its record's GUID, and the units each unit
 * hangs from. Copies inside instances are no records, so they are in no unit.
 */
export interface FileUnits {
  units: ReadonlyMap<string, string>
  parents: ReadonlyMap<string, ReadonlySet<string>>
}

/**
 * What the units read of a file: its pages, each record's header and saved children, and whether
 * a load leaves a record out.
 */
interface UnitReader {
  readonly pages: ReadonlyArray<{ readonly id: string }>
  readonly recordIds: ReadonlySet<string>
  recordHeader(id: string): NodeChange | undefined
  savedChildIds(id: string): string[]
  leftOut(id: string, report?: (instanceId: string) => void): boolean
}

/**
 * The document's own data, never a page's: its variables, its styles and its brushes, which the
 * file keeps on the internal canvas.
 */
function isDocumentData(record: NodeChange): boolean {
  if (record.type === 'VARIABLE' || record.type === 'VARIABLE_SET' || record.type === 'BRUSH')
    return true
  return record.styleType !== undefined && record.styleType !== 'NONE'
}

/**
 * Each stored layer's unit, from the file alone:
 * - the document: the root, the pages, and the document's own data;
 * - a component: a definition and every layer inside it, but a nested definition, which is a unit
 *   of its own;
 * - a holder: one layer outside any definition that holds a definition below it, such as the frame
 *   or the set a component sits in, so a component's edit writes the holders above it and never
 *   its whole page;
 * - a page: every other layer on the page.
 *
 * A slot's content frame, which the file keeps on the internal canvas, is in no unit, nor are its
 * layers: no load builds it as a layer of its own, and a window shows it only as the slot frame of
 * the instance that assigns it, a copy, which an edit writes in that instance's overrides. Nor is
 * an instance a component loop repair leaves out, which no load builds at all; `onLeftOut` hears of
 * each one if the units run the repair first.
 *
 * A unit hangs from the units its layers' parents are in, so every chain ends at the document's.
 * Keys are a kind and a GUID, the same in every window and on every reopen.
 */
export function fileUnits(reader: UnitReader, onLeftOut?: (instanceId: string) => void): FileUnits {
  const units = new Map<string, string>()
  const parents = new Map<string, Set<string>>([[DOCUMENT_UNIT, new Set()]])
  const holdsDefinition = new Map<string, boolean>()
  const holds = (id: string): boolean => {
    const known = holdsDefinition.get(id)
    if (known !== undefined) return known
    const result = reader
      .savedChildIds(id)
      .some((child) => reader.recordHeader(child)?.type === 'SYMBOL' || holds(child))
    holdsDefinition.set(id, result)
    return result
  }
  const place = (id: string, unit: string, parentId: string): void => {
    units.set(id, unit)
    const parentUnit = units.get(parentId)
    let hangsFrom = parents.get(unit)
    if (!hangsFrom) parents.set(unit, (hangsFrom = new Set()))
    if (parentUnit !== undefined && parentUnit !== unit) hangsFrom.add(parentUnit)
  }
  /** The unit of the page being walked, where a holder's other layers go. */
  let page = ''
  /** `layers` is the unit an ordinary child goes in: its definition's, or else its page's. */
  const visit = (id: string, layers: string, inDefinition: boolean): void => {
    for (const child of reader.savedChildIds(id)) {
      const record = reader.recordHeader(child)
      if (!record || record.isSlotContent === true || reader.leftOut(child, onLeftOut)) continue
      if (isDocumentData(record)) {
        place(child, DOCUMENT_UNIT, id)
        visit(child, DOCUMENT_UNIT, inDefinition)
      } else if (record.type === 'SYMBOL') {
        const unit = `component:${child}`
        place(child, unit, id)
        visit(child, unit, true)
      } else if (!inDefinition && holds(child)) {
        place(child, `holder:${child}`, id)
        visit(child, page, false)
      } else {
        place(child, layers, id)
        visit(child, layers, inDefinition)
      }
    }
  }
  const documentId = [...reader.recordIds].find(
    (id) => reader.recordHeader(id)?.type === 'DOCUMENT'
  )
  if (documentId === undefined) throw new Error('The file has no document record')
  units.set(documentId, DOCUMENT_UNIT)
  for (const { id } of reader.pages) {
    units.set(id, DOCUMENT_UNIT)
    page = `page:${id}`
    visit(id, page, false)
  }
  return { units, parents }
}

/**
 * Where the file puts a stored layer: its parent, its index among all of that parent's saved
 * children, whichever units they are in, and its page. The root has no parent, and the root and
 * the pages no page.
 */
export interface SavedPlacement {
  parentId: string | null
  index: number
  pageId: string | null
}

/**
 * Each stored layer's placement in one file. A parent's saved children are indexed once, and a
 * parent's page found once, so the layers of a unit that share one large parent, as a document's
 * styles share the internal canvas, cost one pass over its children.
 */
export function savedPlacements(reader: UnitReader): (id: string) => SavedPlacement {
  const indexes = new Map<string, Map<string, number>>()
  const pages = new Map<string, string | null>()
  const parentOf = (childId: string): string | null => {
    const guid = reader.recordHeader(childId)?.parentIndex?.guid
    return guid ? guidToString(guid) : null
  }
  const childIndexes = (parentId: string): Map<string, number> => {
    let found = indexes.get(parentId)
    if (!found) {
      found = new Map(reader.savedChildIds(parentId).map((child, index) => [child, index]))
      indexes.set(parentId, found)
    }
    return found
  }
  /** The page at or above `id`, the topmost one when pages nest. */
  const pageAt = (id: string | null): string | null => {
    if (id === null) return null
    const known = pages.get(id)
    if (known !== undefined) return known
    const page = pageAt(parentOf(id)) ?? (reader.recordHeader(id)?.type === 'CANVAS' ? id : null)
    pages.set(id, page)
    return page
  }
  return (id) => {
    const parentId = parentOf(id)
    if (parentId === null) return { parentId, index: 0, pageId: null }
    const index = childIndexes(parentId).get(id)
    if (index === undefined)
      throw new Error(`The file does not list ${id} among the children of ${parentId}`)
    return { parentId, index, pageId: pageAt(parentId) }
  }
}
