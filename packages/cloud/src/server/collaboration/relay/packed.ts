import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as Y from 'yjs'

/**
 * Yjs's update readers and writers, except that a value travels from one to the other as the bytes
 * it is stored in. Both update formats store a value the same way, and values are nearly all of a
 * room, so a pass that only moves them costs a fraction of one that unpacks and packs each again.
 *
 * Nothing here looks inside a value, so these read only what the relay already took into a room.
 */
class PackedValue {
  /** Private, so Yjs does not try to freeze it, as it does a value's fields in development. */
  readonly #bytes: Uint8Array

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes
  }

  writeTo(encoder: encoding.Encoder) {
    encoding.writeUint8Array(encoder, this.#bytes)
  }
}

/** An item these readers do not carry over whole, which Yjs's own must read. */
export class UnknownContentError extends Error {
  constructor(kind: number) {
    super(`An update holds content of kind ${kind}, which has no packed form`)
    this.name = 'UnknownContentError'
  }
}

/** The bits of an item's info byte that name its kind of content. */
const KIND_BITS = 0b11111
/** The last of Yjs's kinds whose values are read as `ContentAny` reads them, or not at all. */
const LAST_KNOWN_KIND = 8
/** The info byte of a gap, which holds no content. */
const SKIP_INFO = 10

/**
 * Passes on an info byte whose kind these readers know. A subdocument, the kind past them, reads
 * its options as a value and would lose them packed.
 */
function knownInfo(info: number): number {
  const kind = info & KIND_BITS
  if (kind > LAST_KNOWN_KIND && info !== SKIP_INFO) throw new UnknownContentError(kind)
  return info
}

function skipSized(decoder: decoding.Decoder) {
  const length = decoding.readVarUint(decoder)
  decoder.pos += length
}

/** Moves the decoder past one value, by the type bytes of lib0's `writeAny`. */
function skipValue(decoder: decoding.Decoder) {
  const type = decoding.readUint8(decoder)
  switch (type) {
    // Undefined, null, false, and true are their type alone.
    case 127:
    case 126:
    case 121:
    case 120:
      return
    // An integer goes on while a byte's top bit is set.
    case 125:
      while (decoding.readUint8(decoder) >= 0b10000000);
      return
    // A 32-bit float.
    case 124:
      decoder.pos += 4
      return
    // A 64-bit float and a 64-bit integer.
    case 123:
    case 122:
      decoder.pos += 8
      return
    // A string and bytes.
    case 119:
    case 116:
      skipSized(decoder)
      return
    // An object: each key, then its value.
    case 118:
      for (let left = decoding.readVarUint(decoder); left > 0; left--) {
        skipSized(decoder)
        skipValue(decoder)
      }
      return
    // An array.
    case 117:
      for (let left = decoding.readVarUint(decoder); left > 0; left--) skipValue(decoder)
      return
    default:
      throw new Error(`An update holds a value of unknown type ${type}`)
  }
}

function readPackedValue(decoder: decoding.Decoder): PackedValue {
  const start = decoder.pos
  skipValue(decoder)
  if (decoder.pos > decoder.arr.length) throw new Error('An update ends inside a value')
  return new PackedValue(decoder.arr.subarray(start, decoder.pos))
}

export class PackedDecoderV1 extends Y.UpdateDecoderV1 {
  override readInfo() {
    return knownInfo(super.readInfo())
  }

  override readAny(): unknown {
    return readPackedValue(this.restDecoder)
  }
}

export class PackedDecoderV2 extends Y.UpdateDecoderV2 {
  override readInfo() {
    return knownInfo(super.readInfo())
  }

  override readAny(): unknown {
    return readPackedValue(this.restDecoder)
  }
}

export class PackedEncoderV1 extends Y.UpdateEncoderV1 {
  override writeAny(value: unknown) {
    if (value instanceof PackedValue) value.writeTo(this.restEncoder)
    else super.writeAny(value)
  }
}

export class PackedEncoderV2 extends Y.UpdateEncoderV2 {
  override writeAny(value: unknown) {
    if (value instanceof PackedValue) value.writeTo(this.restEncoder)
    else super.writeAny(value)
  }

  /**
   * An update ends with its values, as they were written, after everything else. Yjs copies them
   * twice on the way there, so they are kept from it and joined on once.
   */
  override toUint8Array() {
    const values = this.restEncoder
    this.restEncoder = encoding.createEncoder()
    const head = super.toUint8Array()
    this.restEncoder = values
    const update = new Uint8Array(head.byteLength + encoding.length(values))
    update.set(head)
    let end = head.byteLength
    for (const written of [...values.bufs, values.cbuf.subarray(0, values.cpos)]) {
      update.set(written, end)
      end += written.byteLength
    }
    return update
  }
}

/** The bits of an item's info byte that say it names an item it was put after, or before. */
const NEIGHBOUR_BITS = 0b11000000
/** The bit that says it is the value of a map's key, which only an item naming neither goes by. */
const MAP_KEY_BIT = 0b00100000

/**
 * Writes updates merged and converted in one pass as Yjs writes them in two. Merging updates that
 * overlap can cut a map's value in two, and the piece after the cut names its neighbour and keeps
 * the key's bit; Yjs drops the bit as it reads the merged update again to convert it.
 */
export class ConvertingEncoderV2 extends PackedEncoderV2 {
  override writeInfo(info: number) {
    super.writeInfo((info & NEIGHBOUR_BITS) === 0 ? info : info & ~MAP_KEY_BIT)
  }
}
