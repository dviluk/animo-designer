import { createHash } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import { constants, deflateRaw } from 'node:zlib'

import { AGENT_PAIRING_RELAY_PATH, RELAY_HEARTBEAT, RELAY_PATH } from '#cloud/contract'
import type { AgentPairingHub, CollaborationRelay, RelayConnection } from '#cloud/server'
import { WebSocketServer, type RawData } from 'ws'

const deflated = promisify(deflateRaw)

/** Past this level a large room takes twice as long to come out a tenth smaller. */
const SYNC_REPLY_LEVEL = 3
/** A reply past this size is compressed in parts at once, on as many threads as Node has for it. */
const SYNC_REPLY_PART_BYTES = 8 * 1024 * 1024
const SYNC_REPLY_PARTS = 4

/**
 * Compresses a sync reply as raw deflate on Node's own threads, so the relay's goes on with other
 * rooms. Each part but the last leaves the stream open at a whole byte, so the parts join into one.
 */
export async function compressSyncReply(update: Uint8Array): Promise<Uint8Array> {
  const parts = Math.max(
    1,
    Math.min(SYNC_REPLY_PARTS, Math.ceil(update.byteLength / SYNC_REPLY_PART_BYTES))
  )
  const size = Math.ceil(update.byteLength / parts)
  const compressed = await Promise.all(
    Array.from({ length: parts }, (_, index) =>
      deflated(update.subarray(index * size, (index + 1) * size), {
        level: SYNC_REPLY_LEVEL,
        finishFlush: index === parts - 1 ? constants.Z_FINISH : constants.Z_SYNC_FLUSH
      })
    )
  )
  return Buffer.concat(compressed)
}

/** A snapshot's SHA-256 in base64, which Node makes about ten times faster than JavaScript does. */
export const snapshotChecksum = (snapshot: Uint8Array): string =>
  createHash('sha256').update(snapshot).digest('base64')

function bytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data)
}

/**
 * Accepts WebSocket upgrades on the relay path of an HTTP server and hands each socket to the
 * relay, and those on the agent pairing path to the pairing hub when the server pairs tabs.
 * Other upgrade requests are refused.
 */
export function attachCollaborationRelay(
  server: Pick<Server, 'on' | 'off'>,
  relay: CollaborationRelay,
  maximumMessageBytes: number,
  pairing?: AgentPairingHub
) {
  // ws enforces the limit before buffering; the relay checks again for other runtimes.
  const sockets = new WebSocketServer({ noServer: true, maxPayload: maximumMessageBytes })

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = new URL(request.url ?? '/', 'http://relay').pathname
    const hubs = { [RELAY_PATH]: relay, [AGENT_PAIRING_RELAY_PATH]: pairing }
    const hub = path === RELAY_PATH || path === AGENT_PAIRING_RELAY_PATH ? hubs[path] : undefined
    if (!hub) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      webSocket.binaryType = 'nodebuffer'
      const connection: RelayConnection = hub.connect({
        send: (data) => webSocket.send(data),
        close: (code, reason) => webSocket.close(code, reason)
      })
      webSocket.on('message', (data, isBinary) => {
        if (!isBinary && new TextDecoder().decode(bytes(data)) === RELAY_HEARTBEAT.ping) {
          webSocket.send(RELAY_HEARTBEAT.pong)
          return
        }
        connection.receive(bytes(data))
      })
      webSocket.on('close', () => connection.closed())
      webSocket.on('error', () => webSocket.terminate())
    })
  }

  server.on('upgrade', upgrade)
  return {
    async close() {
      server.off('upgrade', upgrade)
      pairing?.close()
      await relay.close()
      for (const client of sockets.clients) client.terminate()
      await new Promise<void>((resolve) => {
        sockets.close(() => resolve())
      })
    }
  }
}
