import type { RelaySocket } from './connection'

/** Makes messages when their turn comes; none once their peer no longer wants them. */
type MakeMessages = () => Promise<Uint8Array[]>

/** A socket that keeps its messages in order while one of them is still being made. */
export type OrderedSocket = RelaySocket & {
  /**
   * Sends what `make` resolves to after everything sent before it, and ahead of whatever is sent
   * from now on, which waits. `make` runs at once when nothing is being made, else when its turn
   * comes, so a peer has one made at a time however often it asks.
   */
  sendOnceMade(make: MakeMessages): void
}

/** WebSocket's own code for a server's failure: unlike the relay's refusals, a peer joins again. */
const FAILED_CLOSE = 1011

/**
 * Orders what is sent to `socket`. When messages cannot be made it closes the socket, since its
 * peer would otherwise go on without them, and then tells `onFailure` why.
 */
export function orderedSocket(
  socket: RelaySocket,
  onFailure: (error: unknown) => void
): OrderedSocket {
  /** What waits behind the messages being made, in order; null while none are. */
  let waiting: (Uint8Array | MakeMessages)[] | null = null
  let closed = false

  function close(code: number, reason: string) {
    closed = true
    if (waiting) waiting.length = 0
    socket.close(code, reason)
  }

  async function sendInTurn(first: MakeMessages) {
    const line: (Uint8Array | MakeMessages)[] = [first]
    waiting = line
    try {
      for (let next = line.shift(); next; next = line.shift()) {
        const messages = next instanceof Uint8Array ? [next] : await next()
        if (closed) return
        for (const data of messages) socket.send(data)
      }
    } catch (error) {
      close(FAILED_CLOSE, 'Could not send the collaboration room')
      onFailure(error)
    } finally {
      waiting = null
    }
  }

  return {
    send(data) {
      if (waiting) waiting.push(data)
      else socket.send(data)
    },
    close,
    remember: socket.remember && ((state) => socket.remember?.(state)),
    sendOnceMade(make) {
      if (waiting) waiting.push(make)
      else void sendInTurn(make)
    }
  }
}
