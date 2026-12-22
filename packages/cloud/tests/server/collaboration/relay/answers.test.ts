import { describe, expect, setSystemTime, test } from 'bun:test'

import {
  joinTestRelay,
  memoryStateStore,
  startTestRelay,
  textUpdate,
  until,
  type TestRelayClient
} from '#cloud-tests/helpers/relay'
import { RELAY_CLOSE } from '#cloud/contract'
import type { CollaborationRelay, CollaborationStateStore } from '#cloud/server'
import { UnknownContentError } from '#cloud/server/collaboration/relay/packed'
import { NOTHING_HELD } from '#cloud/server/collaboration/relay/passes'
import * as Y from 'yjs'

import {
  COLLAB_ACTIONS,
  compressSyncReply,
  decodeRoomUpdate,
  encodeSyncReply,
  MAX_COLLAB_MESSAGE_BYTES,
  RELAY_SERVER_PEER
} from '@open-pencil/collab'

const documentId = crypto.randomUUID()

const type = (client: TestRelayClient, text: string) =>
  client.send({
    type: 'message',
    namespace: COLLAB_ACTIONS.yjsUpdate,
    target: null,
    payload: textUpdate(text)
  })

/** Asks the relay for what a peer holding `document` lacks. */
const ask = (client: TestRelayClient, document = new Y.Doc()) =>
  client.send({
    type: 'message',
    namespace: COLLAB_ACTIONS.syncStep1,
    target: RELAY_SERVER_PEER,
    payload: Y.encodeStateVector(document)
  })

/** The document updates a client got, in order, by the channel that brought each. */
const received = (client: TestRelayClient) =>
  client.frames.flatMap((frame) =>
    frame.type === 'message' &&
    (frame.namespace === COLLAB_ACTIONS.syncReply || frame.namespace === COLLAB_ACTIONS.yjsUpdate)
      ? [frame]
      : []
  )

const namespaces = (client: TestRelayClient) => received(client).map((frame) => frame.namespace)

/** Applies all a client got, as its window does, and returns the letters the text holds. */
function lettersOf(client: TestRelayClient, document = new Y.Doc()) {
  for (const { namespace, payload } of received(client)) {
    const compressed = namespace === COLLAB_ACTIONS.syncReply
    const update = decodeRoomUpdate(payload, { limit: MAX_COLLAB_MESSAGE_BYTES, compressed })
    if (update) Y.applyUpdateV2(document, update)
  }
  return [...document.getText('t').toJSON()].toSorted().join('')
}

/** The letters the store holds for the document's room. */
async function savedLetters(store: CollaborationStateStore) {
  const { snapshot, updates } = await store.load({ documentId, roomEpoch: 0 })
  const document = new Y.Doc()
  for (const update of snapshot ? [snapshot, ...updates] : updates) Y.applyUpdate(document, update)
  return [...document.getText('t').toJSON()].toSorted().join('')
}

/** A relay whose answers are compressed only once `release` is called. */
function relayCompressingLater() {
  const waiting: (() => void)[] = []
  const started = startTestRelay({
    compressSyncReply: (update) =>
      new Promise((resolve) => {
        waiting.push(() => resolve(compressSyncReply(update)))
      })
  })
  return {
    ...started,
    asked: () => waiting.length,
    release: () => {
      for (const resolve of waiting.splice(0)) resolve()
    }
  }
}

describe('collaboration relay answers', () => {
  test('sends a joining peer the edits made while its answer was compressed after it', async () => {
    const { relay, release } = relayCompressingLater()
    const alice = await joinTestRelay(relay, documentId)
    type(alice, 'a')
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    type(alice, 'b')
    expect(namespaces(bob)).toEqual([])

    release()
    await until(() => namespaces(bob).length === 2)
    expect(namespaces(bob)).toEqual([COLLAB_ACTIONS.syncReply, COLLAB_ACTIONS.yjsUpdate])
    expect(lettersOf(bob)).toBe('ab')
    // Nothing waits any longer.
    type(alice, 'c')
    expect(namespaces(bob)).toHaveLength(3)
    expect(lettersOf(bob)).toBe('abc')
  })

  test('takes what a peer sends while it is answered at once', async () => {
    const { relay, release } = relayCompressingLater()
    const alice = await joinTestRelay(relay, documentId)
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    type(bob, 'b')
    expect(lettersOf(alice)).toBe('b')
    release()
    await until(() => namespaces(bob).length === 1)
  })

  const departures: Record<string, (relay: CollaborationRelay, peer: TestRelayClient) => void> = {
    'its tab closes': (_, peer) => peer.connection.closed(),
    'the document is taken down': (relay) => relay.closeDocument(documentId),
    'the server shuts down': (relay) => void relay.close()
  }
  for (const [name, depart] of Object.entries(departures)) {
    test(`saves what a peer sent while it was answered when ${name}`, async () => {
      const { relay, asked, release, store } = relayCompressingLater()
      const bob = await joinTestRelay(relay, documentId)
      ask(bob)
      ask(bob)
      type(bob, 'b')
      const offline = new Y.Doc()
      offline.getText('t').insert(0, 'o')
      bob.send({
        type: 'message',
        namespace: COLLAB_ACTIONS.syncReply,
        target: RELAY_SERVER_PEER,
        payload: encodeSyncReply(offline, NOTHING_HELD)
      })
      depart(relay, bob)
      await until(async () => (await savedLetters(store)) === 'bo')

      release()
      await new Promise((resolve) => {
        setTimeout(resolve, 5)
      })
      expect(namespaces(bob)).toEqual([])
      // Its second request goes unanswered, since nobody is there to read it.
      expect(asked()).toBe(0)
    })
  }

  test('compresses a room as it opens, once for everyone who joins it as it is', async () => {
    const compressed: number[] = []
    const { relay } = startTestRelay({
      compressSyncReply: async (update) => {
        compressed.push(update.byteLength)
        return compressSyncReply(update)
      }
    })
    const [alice, bob] = [
      await joinTestRelay(relay, documentId),
      await joinTestRelay(relay, documentId)
    ]
    // Before anyone asked.
    expect(compressed).toHaveLength(1)
    ask(alice)
    ask(bob)
    await until(() => namespaces(alice).length === 1 && namespaces(bob).length === 1)
    expect(compressed).toHaveLength(1)

    type(alice, 'a')
    const carol = await joinTestRelay(relay, documentId)
    ask(carol)
    await until(() => namespaces(carol).length === 1)
    expect(compressed).toHaveLength(2)
    expect(lettersOf(carol)).toBe('a')
  })

  test('answers the next peer after an answer that could not be made', async () => {
    let failing = true
    const { relay } = startTestRelay({
      compressSyncReply: async (update) => {
        if (failing) throw new Error('No memory')
        return compressSyncReply(update)
      }
    })
    const alice = await joinTestRelay(relay, documentId)
    ask(alice)
    await until(() => alice.closed !== null)
    failing = false
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    await until(() => namespaces(bob).length === 1)
  })

  test('makes one answer at a time for a peer that asks again', async () => {
    const { relay, asked, release } = relayCompressingLater()
    const alice = await joinTestRelay(relay, documentId)
    // What was compressed as the room opened, before its first edit.
    release()
    type(alice, 'a')
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    type(alice, 'b')
    ask(bob)
    expect(asked()).toBe(1)
    release()
    await until(() => asked() === 1)
    type(alice, 'c')
    expect(namespaces(bob)).toEqual([COLLAB_ACTIONS.syncReply, COLLAB_ACTIONS.yjsUpdate])
    release()
    await until(() => namespaces(bob).length === 4)
    expect(namespaces(bob).slice(2)).toEqual([COLLAB_ACTIONS.syncReply, COLLAB_ACTIONS.yjsUpdate])
    expect(lettersOf(bob)).toBe('abc')
  })

  test('sends no answer to a peer whose ticket lapsed while it was made', async () => {
    const { relay, release } = relayCompressingLater()
    const bob = await joinTestRelay(relay, documentId, { permission: 'view' })
    ask(bob)
    try {
      // Past the five minutes a test's ticket holds.
      setSystemTime(Date.now() + 301_000)
      release()
      await until(() => bob.closed !== null)
    } finally {
      setSystemTime()
    }
    expect(bob.closed?.code).toBe(RELAY_CLOSE.expired)
    expect(namespaces(bob)).toEqual([])
  })

  test('answers another room while one is being compressed', async () => {
    const { relay, asked, release } = relayCompressingLater()
    const [bob, carol] = [
      await joinTestRelay(relay, documentId),
      await joinTestRelay(relay, crypto.randomUUID())
    ]
    ask(bob)
    ask(carol)
    expect(asked()).toBe(2)
    release()
    await until(() => namespaces(bob).length === 1 && namespaces(carol).length === 1)
  })

  test('sends a peer that holds part of the room only what it lacks', async () => {
    const { relay } = startTestRelay()
    const alice = await joinTestRelay(relay, documentId)
    type(alice, 'a'.repeat(5_000))
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    const document = new Y.Doc()
    lettersOf(bob, document)

    type(alice, 'b')
    const again = await joinTestRelay(relay, documentId)
    ask(again, document)
    const [reply] = received(again)
    const update = decodeRoomUpdate(reply?.payload ?? new Uint8Array(), {
      limit: MAX_COLLAB_MESSAGE_BYTES,
      compressed: true
    })
    expect(update?.byteLength).toBeLessThan(100)
    expect(lettersOf(again, document)).toBe(`${'a'.repeat(5_000)}b`)
  })

  test('closes a peer whose answer cannot be made, sending none of what waited', async () => {
    const reports: string[] = []
    const { relay } = startTestRelay({
      compressSyncReply: () => Promise.reject(new Error('No memory')),
      onError: (message) => reports.push(message)
    })
    const alice = await joinTestRelay(relay, documentId)
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    type(alice, 'a')
    await until(() => bob.closed !== null)
    // Not one of the relay's refusals, which an editor takes as final.
    expect(bob.closed?.code).toBe(1011)
    expect(namespaces(bob)).toEqual([])
    expect(reports).toEqual(['Answering a collaboration peer failed'])
    expect(alice.closed).toBeNull()
  })

  test('sends no answer from a room a restore ended meanwhile', async () => {
    const { relay, release } = relayCompressingLater()
    const bob = await joinTestRelay(relay, documentId)
    ask(bob)
    relay.startOver(documentId)
    release()
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
    expect(bob.closed?.code).toBe(RELAY_CLOSE.restored)
    expect(namespaces(bob)).toEqual([])
  })

  test('answers from the last save of a room reopened while that save was on its way', async () => {
    const memory = memoryStateStore()
    const landing: (() => void)[] = []
    const { relay } = startTestRelay({
      store: {
        ...memory.store,
        async compact(...save) {
          await new Promise<void>((resolve) => {
            landing.push(resolve)
          })
          await memory.store.compact(...save)
        }
      },
      // Only the save on closing writes, so the reopened room has nothing else to load.
      persistDelayMs: 60_000
    })
    const alice = await joinTestRelay(relay, documentId)
    type(alice, 'a')
    alice.connection.closed()
    const joining = joinTestRelay(relay, documentId)
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
    expect(landing).toHaveLength(1)
    expect(memory.holds({ documentId, roomEpoch: 0 })).toBe(false)
    for (const land of landing) land()
    const bob = await joining
    ask(bob)
    expect(lettersOf(bob)).toBe('a')
  })

  test('opens a room only Yjs can read, and says which room and why', async () => {
    const reports: unknown[][] = []
    const { relay, store } = startTestRelay({
      onError: (...report) => reports.push(report)
    })
    const document = new Y.Doc()
    document.getText('t').insert(0, 'kept')
    document.getMap('m').set('sub', new Y.Doc())
    await store.compact({ documentId, roomEpoch: 0 }, 1, Y.encodeStateAsUpdate(document))

    const alice = await joinTestRelay(relay, documentId)
    ask(alice)
    expect(lettersOf(alice)).toBe([...'kept'].toSorted().join(''))
    type(alice, '!')
    alice.connection.closed()
    await relay.close()

    const saved = new Y.Doc()
    const { snapshot, updates } = await store.load({ documentId, roomEpoch: 0 })
    for (const update of snapshot ? [snapshot, ...updates] : updates) Y.applyUpdate(saved, update)
    expect(saved.getText('t').toJSON()).toContain('kept')
    expect(saved.getText('t').toJSON()).toContain('!')
    expect(saved.getMap('m').get('sub')).toBeInstanceOf(Y.Doc)
    expect(reports).toEqual([
      [
        'Reading a collaboration room fast failed; Yjs reads it',
        expect.any(UnknownContentError),
        { documentId, roomEpoch: 0 }
      ]
    ])
  })
})
