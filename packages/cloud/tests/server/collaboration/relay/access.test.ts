import { describe, expect, test } from 'bun:test'

import {
  guest,
  joinTestRelay,
  relayTicket,
  startTestRelay,
  textOfSyncReply,
  textUpdate,
  until,
  user,
  type RelayTicketOptions,
  type TestRelayClient
} from '#cloud-tests/helpers/relay'
import { RELAY_CLOSE, type DocumentPermission } from '#cloud/contract'
import type { RelayAuthorization } from '#cloud/server'
import * as Y from 'yjs'

import { COLLAB_ACTIONS, RELAY_SERVER_PEER } from '@open-pencil/collab'
import { createDeferred } from '@open-pencil/std/async'

const documentId = crypto.randomUUID()
const LINK = { id: crypto.randomUUID(), secretHash: 'the hash of the secret' }

/** Whom an answer is about: a person by account, or whoever came by a link. */
const askedFor = ({ principal, share }: RelayAuthorization) =>
  share?.id ?? (principal.kind === 'user' ? principal.userId : principal.guestId)

/** A relay that may be told an access changed, and what each person or link may do now. */
function relayWithAccess() {
  const now = new Map<string, DocumentPermission | null>()
  const asked: string[] = []
  let answering: Promise<unknown> = Promise.resolve()
  let fails = false
  const started = startTestRelay({
    currentPermission: async (authorization) => {
      const who = askedFor(authorization)
      asked.push(who)
      const answer = now.get(who)
      await answering
      if (fails) throw new Error('The database is down')
      return answer === undefined ? 'edit' : answer
    }
  })
  const { relay } = started
  return {
    ...started,
    asked,
    join: (who: string, ticket: Partial<RelayTicketOptions> = {}) =>
      joinTestRelay(relay, documentId, { principal: user(who), ...ticket }),
    /** Stores what someone may do without telling the relay. */
    store: (who: string, permission: DocumentPermission | null) => now.set(who, permission),
    /** Changes a person's access, as the server does: stored first, then told. */
    change(userId: string, permission: DocumentPermission | null) {
      now.set(userId, permission)
      void relay.accessChanged({ documentIds: [documentId], of: { userId } })
    },
    changeLink(permission: DocumentPermission | null) {
      now.set(LINK.id, permission)
      void relay.accessChanged({ documentIds: [documentId], of: { shareId: LINK.id } })
    },
    /** Holds every answer from now on until the returned function is called. */
    holdAnswers() {
      const held = createDeferred<undefined>()
      answering = held.promise
      return () => held.resolve(undefined)
    },
    failAnswers() {
      fails = true
    }
  }
}

type Access = ReturnType<typeof relayWithAccess>

const draws = (client: TestRelayClient, text: string) =>
  client.send({
    type: 'message',
    namespace: COLLAB_ACTIONS.yjsUpdate,
    target: null,
    payload: textUpdate(text)
  })

const heard = (client: TestRelayClient) =>
  client.messages(COLLAB_ACTIONS.yjsUpdate).map(({ payload }) => {
    const document = new Y.Doc()
    Y.applyUpdateV2(document, payload)
    return document.getText('t').toString()
  })

/** What the room holds, as someone who joins now is told. */
async function held({ join }: Access) {
  const reader = await join('reader', { permission: 'view' })
  reader.send({
    type: 'message',
    namespace: COLLAB_ACTIONS.syncStep1,
    target: RELAY_SERVER_PEER,
    payload: Y.encodeStateVector(new Y.Doc())
  })
  await until(() => reader.messages(COLLAB_ACTIONS.syncReply).length > 0)
  const text = textOfSyncReply(
    reader.messages(COLLAB_ACTIONS.syncReply)[0]?.payload ?? new Uint8Array()
  )
  reader.connection.closed()
  return text
}

/** Lets answers under way arrive, for what must not happen after them. */
const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 5)
  })

describe('an access taken back', () => {
  test('puts its person out at once, and leaves the others drawing in the same room', async () => {
    const access = relayWithAccess()
    const [ada, ben, carol] = [
      await access.join('ada'),
      await access.join('ben'),
      await access.join('carol')
    ]
    draws(carol, 'carol ')
    access.change('carol', null)
    await until(() => carol.closed !== null)
    expect(carol.closed?.code).toBe(RELAY_CLOSE.unauthorized)

    draws(ada, 'ada ')
    expect(heard(ben)).toEqual(['carol ', 'ada '])
    expect([ada.closed, ben.closed]).toEqual([null, null])
    expect(ada.frames).toContainEqual({ type: 'leave', peerId: carol.peerId() ?? '' })
    expect((await held(access)).split(' ').toSorted()).toEqual(['', 'ada', 'carol'])
    // Only the person whose access changed was asked about again.
    expect(access.asked.filter((who) => who === 'ada')).toHaveLength(1)
  })

  test('puts out everyone who came by a link, signed in or not, and leaves the members', async () => {
    const access = relayWithAccess()
    const member = await access.join('ada')
    const visitor = await access.join('', { principal: guest('visitor'), share: LINK })
    const signedIn = await access.join('ben', { share: LINK })
    access.changeLink(null)
    await until(() => visitor.closed !== null && signedIn.closed !== null)
    expect([visitor.closed?.code, signedIn.closed?.code]).toEqual([
      RELAY_CLOSE.unauthorized,
      RELAY_CLOSE.unauthorized
    ])
    expect(member.closed).toBeNull()
  })

  test('leaves someone who also came by a link in the room through it', async () => {
    const access = relayWithAccess()
    const own = await access.join('ben')
    const linked = await access.join('ben', { share: LINK })
    access.change('ben', null)
    await until(() => own.closed !== null)
    await settle()
    expect(linked.closed).toBeNull()
  })

  test('refuses its person at the door with the ticket they had', async () => {
    const access = relayWithAccess()
    await access.join('ada')
    access.store('carol', null)
    const back = await access.join('carol')
    expect(back.closed?.code).toBe(RELAY_CLOSE.unauthorized)
    expect(back.peerId()).toBeUndefined()
  })

  test('is asked about again when it changed while someone was at the door', async () => {
    const access = relayWithAccess()
    const answer = access.holdAnswers()
    const joining = access.join('carol')
    await until(() => access.asked.includes('carol'))
    access.change('carol', null)
    answer()
    expect((await joining).closed?.code).toBe(RELAY_CLOSE.unauthorized)
  })

  test('ends in every document it was for, and in no other', async () => {
    const access = relayWithAccess()
    const other = crypto.randomUUID()
    const here = await access.join('carol')
    const there = await joinTestRelay(access.relay, other, { principal: user('carol') })
    access.store('carol', null)
    await access.relay.accessChanged({ documentIds: [other], of: { userId: 'carol' } })
    expect(there.closed?.code).toBe(RELAY_CLOSE.unauthorized)
    expect(here.closed).toBeNull()
  })

  test('takes nothing more from a socket that has yet to close', async () => {
    const access = relayWithAccess()
    const ada = await access.join('ada')
    const carol = await joinTestRelay(
      access.relay,
      documentId,
      { principal: user('carol') },
      { closesSlowly: true }
    )
    access.change('carol', null)
    await until(() => carol.closed !== null)
    draws(carol, 'late ')
    // Nor does the ticket it had let it back in.
    carol.send({
      type: 'auth',
      token: await relayTicket({ documentId, permission: 'edit', principal: user('carol') })
    })
    await settle()
    draws(carol, 'later ')
    expect(heard(ada)).toEqual([])
    draws(ada, 'ada ')
    expect(heard(carol)).toEqual([])
    expect(await held(access)).toBe('ada ')
  })

  test('has whoever nothing can be said of ask for a fresh ticket', async () => {
    const access = relayWithAccess()
    const [ada, carol] = [await access.join('ada'), await access.join('carol')]
    access.failAnswers()
    access.change('carol', null)
    await until(() => carol.closed !== null)
    expect(carol.closed?.code).toBe(RELAY_CLOSE.expired)
    expect(ada.closed).toBeNull()
  })
})

describe('an access lowered to viewing', () => {
  test('takes no edit from then on, and lets its person back into the room to look', async () => {
    const access = relayWithAccess()
    const [ada, carol] = [await access.join('ada'), await access.join('carol')]
    draws(carol, 'before ')
    access.change('carol', 'view')
    // The relay's word to come back with a fresh ticket, which says they may view.
    await until(() => carol.closed !== null)
    expect(carol.closed?.code).toBe(RELAY_CLOSE.expired)

    const viewing = await access.join('carol', { permission: 'view' })
    draws(viewing, 'after ')
    draws(ada, 'ada ')
    expect(viewing.closed).toBeNull()
    expect(heard(ada)).toEqual(['before '])
    expect(heard(viewing)).toEqual(['ada '])
  })

  test('isn’t raised again by the ticket from before, at the door or as a refresh', async () => {
    const access = relayWithAccess()
    const viewing = await access.join('carol', { permission: 'view' })
    access.store('carol', 'view')
    expect((await access.join('carol')).closed?.code).toBe(RELAY_CLOSE.expired)

    viewing.send({
      type: 'auth',
      token: await relayTicket({ documentId, permission: 'edit', principal: user('carol') })
    })
    await until(() => viewing.closed !== null)
    expect(viewing.closed?.code).toBe(RELAY_CLOSE.expired)
  })

  test('isn’t raised by a ticket: someone who may edit views with one that says so', async () => {
    const access = relayWithAccess()
    const [ada, viewing] = [
      await access.join('ada'),
      await access.join('ben', { permission: 'view' })
    ]
    access.change('ben', 'edit')
    await settle()
    draws(viewing, 'ben ')
    expect(viewing.closed).toBeNull()
    expect(heard(ada)).toEqual([])
  })
})

describe('a refreshed ticket', () => {
  /** Ada and Ben in the room, and Ben's fresh ticket on its way to the relay. */
  async function twoDraw() {
    const access = relayWithAccess()
    const [ada, ben] = [await access.join('ada'), await access.join('ben')]
    const asked = () => access.asked.filter((who) => who === 'ben').length
    return {
      access,
      ada,
      ben,
      async refresh() {
        const before = asked()
        ben.send({
          type: 'auth',
          token: await relayTicket({ documentId, permission: 'edit', principal: user('ben') })
        })
        await until(() => asked() === before + 1)
      }
    }
  }

  test('keeps its peer in the room while the access holds, and while nothing can be said', async () => {
    const { access, ada, ben, refresh } = await twoDraw()
    await refresh()
    access.failAnswers()
    await refresh()
    await settle()
    draws(ben, 'ben ')
    expect(ben.closed).toBeNull()
    expect(heard(ada)).toEqual(['ben '])
  })

  test('holds up nothing its peer draws while the answer is on its way', async () => {
    const { access, ada, ben, refresh } = await twoDraw()
    const answer = access.holdAnswers()
    await refresh()
    draws(ben, 'ben ')
    expect(heard(ada)).toEqual(['ben '])
    // Gone before the answer, as a window that closes: what it drew stays in the room.
    ben.connection.closed()
    answer()
    await settle()
    expect(await held(access)).toBe('ben ')
  })
})
