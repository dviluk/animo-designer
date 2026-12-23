import { afterEach, describe, expect, jest, test } from 'bun:test'

import { until } from '#cloud-tests/helpers/relay'
import { createCloudRelayJoin } from '#cloud/client/rooms/relay'
import { RELAY_CLOSE, relayServerMessages } from '#cloud/contract'

import { createDeferred } from '@open-pencil/std/async'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  jest.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A peer of a relay that welcomes whoever connects, and of a server that issues it `tickets`. */
async function joined({ tickets: issued }: { tickets: number }) {
  const sockets: Bun.ServerWebSocket[] = []
  const relay = Bun.serve({
    port: 0,
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null)),
    websocket: {
      open(socket) {
        sockets.push(socket)
        for (const part of relayServerMessages({
          type: 'welcome',
          peerId: 'me',
          peers: ['server']
        }))
          socket.send(part)
      },
      message: () => undefined
    }
  })
  const seen = {
    tickets: 0,
    refusals: [] as number[],
    left: [] as string[],
    delays: [] as number[]
  }
  const transport = createCloudRelayJoin({
    url: `ws://127.0.0.1:${relay.port}`,
    async ticket() {
      if (++seen.tickets > issued) throw new Error('Not found')
      return { token: 'ticket', expiresAt: new Date(Date.now() + 300_000).toISOString() }
    },
    isTurnedAway: () => true,
    onRefused: (code) => seen.refusals.push(code),
    onError: () => undefined,
    reconnectDelayMs(attempt) {
      seen.delays.push(attempt)
      return 1
    }
  })('room')
  let present = false
  const welcome = createDeferred<undefined>()
  transport.onPeerJoin(() => {
    present = true
    welcome.resolve(undefined)
  })
  transport.onPeerLeave((peerId) => {
    present = false
    seen.left.push(peerId)
  })
  cleanups.push(
    () => relay.stop(true),
    () => transport.leave()
  )
  // Not `until`: a test with a clock of its own has no timer to poll by.
  await welcome.promise
  return { seen, sockets, isIn: () => present }
}

describe('a peer the server gives no ticket any more', () => {
  test('is turned away as it comes back, and asks no further', async () => {
    const { seen, sockets } = await joined({ tickets: 1 })
    sockets[0]?.close(1011)
    await until(() => seen.refusals.length > 0)
    await Bun.sleep(20)
    expect(seen.refusals).toEqual([RELAY_CLOSE.unauthorized])
    expect([seen.tickets, sockets.length]).toEqual([2, 1])
  })

  test('is turned away as it refreshes its ticket', async () => {
    jest.useFakeTimers()
    const { seen, isIn } = await joined({ tickets: 1 })
    // A minute before the ticket ends.
    jest.advanceTimersByTime(240_000)
    jest.useRealTimers()
    await until(() => seen.refusals.length > 0)
    expect(seen.refusals).toEqual([RELAY_CLOSE.unauthorized])
    expect([isIn(), seen.left]).toEqual([false, ['server']])
  })
})

test('a relay that asks for a fresh ticket gets it at once, and after a while from then on', async () => {
  const { seen, sockets, isIn } = await joined({ tickets: 3 })
  for (let asked = 1; asked <= 2; asked++) {
    sockets.at(-1)?.close(RELAY_CLOSE.expired, 'Access to the document changed')
    await until(() => sockets.length === asked + 1 && isIn())
  }
  expect(seen.delays).toEqual([1])
  expect(seen.refusals).toEqual([])
})
