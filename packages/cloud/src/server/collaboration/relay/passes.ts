import * as Y from 'yjs'

import {
  ConvertingEncoderV2,
  PackedDecoderV1,
  PackedDecoderV2,
  PackedEncoderV1,
  PackedEncoderV2
} from './packed'

/** A state vector naming nothing: its holder lacks the whole document. */
export const NOTHING_HELD = new Uint8Array([0])

/**
 * The passes the relay makes over a room's encoded state. Each reads the room from end to end on
 * the relay's one thread, so what a pass costs, every other room waits.
 */
export type RoomPasses = {
  /** The V1 updates a store saved, at least one, as one V2 update. */
  load(saved: Uint8Array[]): Uint8Array
  /** Several V2 updates as one. */
  merge(updates: Uint8Array[]): Uint8Array
  /** Which updates a V2 update holds. */
  stateVector(update: Uint8Array): Uint8Array
  /** What a V2 update holds that a peer with `stateVector` lacks. */
  missing(update: Uint8Array, stateVector: Uint8Array): Uint8Array
  /** A V2 update as V1, the format rooms are saved in. */
  save(update: Uint8Array): Uint8Array
}

/** The passes as Yjs makes them, unpacking every value and packing it again. */
export const yjsPasses: RoomPasses = {
  // One merge first, so the conversion holds one copy of the room beside its result.
  load: (saved) => Y.convertUpdateFormatV1ToV2(Y.mergeUpdates(saved)),
  merge: (updates) => Y.mergeUpdatesV2(updates),
  stateVector: (update) => Y.encodeStateVectorFromUpdateV2(update),
  missing: (update, stateVector) => Y.diffUpdateV2(update, stateVector),
  save: (update) => Y.convertUpdateFormatV2ToV1(update)
}

/** The same passes, writing the same bytes, with each value carried over packed. */
export const packedPasses: RoomPasses = {
  load(saved) {
    const [first, ...rest] = saved
    // Yjs hands a lone update back as it came, still V1, rather than write it in the other format.
    return first && rest.length === 0
      ? Y.diffUpdateV2(first, NOTHING_HELD, PackedDecoderV1, PackedEncoderV2)
      : Y.mergeUpdatesV2(saved, PackedDecoderV1, ConvertingEncoderV2)
  },
  merge: (updates) => Y.mergeUpdatesV2(updates, PackedDecoderV2, PackedEncoderV2),
  stateVector: (update) => Y.encodeStateVectorFromUpdateV2(update, undefined, PackedDecoderV2),
  missing: (update, stateVector) =>
    Y.diffUpdateV2(update, stateVector, PackedDecoderV2, PackedEncoderV2),
  save: (update) => Y.diffUpdateV2(update, NOTHING_HELD, PackedDecoderV2, PackedEncoderV1)
}

/**
 * One room's passes: `fast`, until one throws on what Yjs then reads. From there Yjs makes every
 * pass of the room, which opens slowly rather than not at all, and `onFallback` is told once. What
 * Yjs cannot read either throws as Yjs does.
 */
export function guardedPasses(
  onFallback: (error: unknown) => void,
  fast: RoomPasses = packedPasses
): RoomPasses {
  let passes = fast
  function run(pass: (passes: RoomPasses) => Uint8Array): Uint8Array {
    try {
      return pass(passes)
    } catch (error) {
      if (passes === yjsPasses) throw error
      const result = pass(yjsPasses)
      passes = yjsPasses
      onFallback(error)
      return result
    }
  }
  return {
    load: (saved) => run((by) => by.load(saved)),
    merge: (updates) => run((by) => by.merge(updates)),
    stateVector: (update) => run((by) => by.stateVector(update)),
    missing: (update, stateVector) => run((by) => by.missing(update, stateVector)),
    save: (update) => run((by) => by.save(update))
  }
}
