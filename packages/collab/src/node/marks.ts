import { uniq } from 'es-toolkit'

import type { SourceMetadata } from '@open-pencil/scene-graph'

/**
 * A layer's source metadata as this peer takes it from the room: the room's, with the marks of
 * edited fields this peer had and one for each field that `arrived` with another value. A save
 * writes an unmarked field as the file has it, and all of a layer's marks travel as one value, so
 * when two peers edit different fields of it at once the room keeps the marks of one of them. A
 * layer the room holds unmarked was edited by nobody: what arrives of it is layout its peers derived.
 */
export function takeMarks(
  own: SourceMetadata,
  room: SourceMetadata,
  arrived: readonly string[]
): SourceMetadata {
  const marks = room.editedFields.length > 0 ? [...room.editedFields, ...arrived] : []
  return { ...room, editedFields: uniq([...own.editedFields, ...marks]) }
}
