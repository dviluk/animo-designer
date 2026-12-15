import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'

import { randomIndex } from '@open-pencil/std/random'

/** Figma reads both parts of a GUID as signed 32-bit integers and drops records beyond them. */
const MAX_ID_SESSION = 0x7fffffff

/** Sessions 0 and 1 hold FIG's document and internal-resource records and counter GUIDs. */
const FIRST_RANDOM_SESSION = 2

/**
 * Sessions from here up hold ids derived from a stored file alone, so two windows that read one
 * design name each layer without a record of its own the same way. Random sessions stay below.
 */
export const DERIVED_SESSION_MIN = 2 ** 30

/** A random session, as Yjs picks each document's `clientID`, so processes never share IDs. */
export function randomIdSession(): number {
  return FIRST_RANDOM_SESSION + randomIndex(DERIVED_SESSION_MIN - FIRST_RANDOM_SESSION)
}

let idSession = randomIdSession()
let nextLocalID = 1

/**
 * Sets the session part of the IDs this process mints, as in Figma's `sessionID:localID` GUIDs.
 * Every process starts in a random session, so layers that the editor, the CLI, or MCP add to
 * copies of one file never share IDs. Tests and fixtures that need the same IDs on every run
 * set a fixed session or give the graph its own generator. Returns the previous session.
 */
export function setIdSession(sessionId: number): number {
  if (!Number.isInteger(sessionId) || sessionId < 0 || sessionId > MAX_ID_SESSION) {
    throw new RangeError('sessionId must be a non-negative 31-bit integer')
  }
  const previous = idSession
  idSession = sessionId
  return previous
}

export function generateId(): string {
  return `${idSession}:${nextLocalID++}`
}

function digestWords(bytes: Uint8Array): DataView {
  const digest = sha256(bytes)
  return new DataView(digest.buffer, digest.byteOffset, digest.byteLength)
}

/**
 * The id of a layer that has no record of its own, from the ids it is made from alone: a copy from
 * its instance and the component layer it copies, a repeated record from its GUID and its parent.
 * Its session falls in the kept range and its local part in 1 to 2^31-1, 61 bits in all, so a load
 * gives the same id in any order and in any window.
 */
export function deriveLayerId(parts: readonly string[]): string {
  const words = digestWords(utf8ToBytes(JSON.stringify(parts)))
  const session =
    DERIVED_SESSION_MIN + (words.getUint32(0) % (MAX_ID_SESSION - DERIVED_SESSION_MIN + 1))
  const local = 1 + (words.getUint32(4) % MAX_ID_SESSION)
  return `${session}:${local}`
}

/** A derived id another layer or entity already holds: never replaced by a next free id. */
export class LayerIdCollisionError extends Error {
  override name = 'LayerIdCollisionError'
}

/**
 * `deriveLayerId(parts)` for the layer `layer` describes, refused loudly when `holder` names who
 * already holds that id, another layer or entity. The refusal names both and is logged.
 *
 * `ownedElsewhere` says an id belongs to another layer that may hold it, such as a copy that a
 * detach freed under the id it had and a save kept as a record: the layer described is another
 * one, so it takes the next id derived from the same parts, never the next free one. A load asks
 * the file's records, read or not, so any order of reading names its layers the same; a sync asks
 * only the graph, which doesn't know the records of pages it hasn't read.
 */
export function claimDerivedLayerId(
  parts: readonly string[],
  layer: string,
  holder: (id: string) => string | undefined,
  ownedElsewhere: (id: string) => boolean = () => false
): string {
  let id = deriveLayerId(parts)
  for (let next = 1; ownedElsewhere(id); next++) id = deriveLayerId([...parts, String(next)])
  const taken = holder(id)
  if (taken === undefined) return id
  const message = `The id ${id} derived for ${layer} is already ${taken}`
  console.error(message)
  throw new LayerIdCollisionError(message)
}

/**
 * A Yjs client id taken from `bytes`: above 2^32, which no random client id reaches, and below
 * 2^53, so two windows that write the same bytes write them as one client.
 */
export function derivedClientId(bytes: Uint8Array): number {
  const words = digestWords(bytes)
  return 2 ** 32 + (words.getUint32(0) % 2 ** 20) * 2 ** 32 + words.getUint32(4)
}
