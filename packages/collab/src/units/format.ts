import * as v from 'valibot'

import type { YMeta } from '../shared-tree/fields'

/**
 * The format of the units a room holds: what a build makes of a file and how it is encoded. A
 * change that gives one file's unit other bytes moves it, and a deploy that moves it runs the
 * older rooms' step for every room, so tabs on two builds never write two units for one key.
 */
export const UNIT_FORMAT = 1

/** The meta entry the document's unit records the format under, as one of its own items. */
export const UNIT_FORMAT_KEY = 'unitFormat'

const formatSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1))

/** The unit format the room's document unit recorded, or undefined while it holds none. */
export function readUnitFormat(meta: YMeta): number | undefined {
  const result = v.safeParse(formatSchema, meta.get(UNIT_FORMAT_KEY))
  return result.success ? result.output : undefined
}
