import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { resolveEditorProfile } from '@open-pencil/core'
import * as figModule from '@open-pencil/core/io/formats/fig'
import { ALL_TOOLS } from '@open-pencil/core/tools'
import { SceneGraph } from '@open-pencil/scene-graph'
import { createDeferred } from '@open-pencil/std/async'
import { expectDefined, getNodeOrThrow } from '@open-pencil/test-support/assert'

import { runEditorTool } from '@/app/ai/tools/runner'
import { handleUndo } from '@/app/automation/bridge/app-handlers'
import { makeFigmaFromStore } from '@/app/automation/bridge/figma-factory'
import {
  leaveRefusedRoom,
  rejoinRefusedRoom,
  restartCloudRoom,
  startCloudRoom,
  watchCloudRooms
} from '@/app/cloud/rooms/live'
import { roomForStore } from '@/app/collab/rooms'
import { areEditsPaused, pauseEdits } from '@/app/editor/edit-pause'
import type { EditorStore } from '@/app/editor/session'

import { cleanups, openRoom, runCleanups, startRelay, until } from '#tests/helpers/collab/cloud'
import {
  pageNamed,
  settle,
  showPage,
  tabReading,
  topLayer
} from '#tests/helpers/collab/component-tabs'
import { openCloudTab, rushClock, type CloudTabServer } from '#tests/helpers/collab/open-tab'
import { adaEdits, pagesOf, showEveryPage, storedDesign } from '#tests/helpers/collab/two-pages'

beforeEach(() => {
  // The automation FigmaAPI reads the viewport size from the window.
  Object.assign(globalThis, { window: { innerWidth: 1024, innerHeight: 768 } })
})

afterEach(async () => {
  await runCleanups()
  Reflect.deleteProperty(globalThis, 'window')
})

const PAUSED = /edits are paused/
const widenCard = (graph: SceneGraph) =>
  graph.updateNode(topLayer(graph, 'Cover', 'Card').id, { width: 240 })

/**
 * Grace's tab of a design whose card Ada widened since it was saved. Her server gives out no ticket
 * for its room until `answer`, which waits for Ada's change to show.
 */
async function graceOpens({ onServer = true }: { onServer?: boolean } = {}) {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const file = await storedDesign()
  if (onServer) await adaEdits(relay, documentId, file, widenCard)
  let held = createDeferred<undefined>()
  let asked = 0
  const next = relay.tickets(documentId, 'Grace', 'edit', 'user')
  const server: CloudTabServer = {
    userId: 'grace',
    async ticket() {
      asked++
      await held.promise
      return next()
    }
  }
  const {
    store: grace,
    tab,
    refreshAccount
  } = await openCloudTab(file, documentId, server, {
    onServer
  })
  const cardId = topLayer(grace.graph, 'Cover', 'Card').id
  /** The card in Grace's tab, whatever its name is by now. */
  const card = () => getNodeOrThrow(grace.graph, cardId)
  return {
    grace,
    card,
    renameCard: (name: string) => grace.updateNodeWithUndo(cardId, { name }),
    tab,
    server,
    refreshAccount,
    asked: () => asked,
    /** Lets the tickets asked for so far go, and those asked for from now on. */
    letTicketsOut: () => held.resolve(undefined),
    async answer() {
      held.resolve(undefined)
      await until(() => card().width === 240)
      await settle()
    },
    /** Holds back the tickets asked for from now on. */
    holdAgain() {
      held = createDeferred<undefined>()
    },
    /** What someone who opens the design now sees. */
    async newcomerSees() {
      const eve = await tabReading('this thread', file)
      const room = openRoom(relay, eve, { documentId, name: 'Eve' })
      await until(() => room.session.hasDocument.value && room.session.roomHasDocument())
      await settle()
      await showEveryPage(eve)
      return pagesOf(eve.graph)
    }
  }
}

function createFrameTool(store: EditorStore) {
  return runEditorTool({
    store,
    figma: makeFigmaFromStore(store, pageNamed(store.graph, 'Cover')),
    def: expectDefined(
      ALL_TOOLS.find(({ name }) => name === 'create_shape'),
      'create_shape'
    ),
    args: { type: 'FRAME', name: 'Agent', x: 0, y: 0, width: 70, height: 30 },
    source: 'MCP'
  })
}

/** Asks for an undo in the tab as an agent does. */
const agentUndoes = (store: EditorStore, documentId: string, signal?: AbortSignal) =>
  handleUndo(
    {
      store,
      documentId,
      documentName: 'Design',
      pageId: pageNamed(store.graph, 'Cover'),
      pageName: 'Cover'
    },
    {},
    signal
  )

describe('while the room has not answered', () => {
  test('the person’s edits and undo are refused, and looking around goes on', async () => {
    const { grace, card, asked, answer, newcomerSees, renameCard } = await graceOpens()
    const started = startCloudRoom(grace)
    await until(() => asked() > 0)
    grace.select([card().id])
    const before = pagesOf(grace.graph)
    for (const edit of [
      () => renameCard('Mine'),
      () => grace.createShape('FRAME', 100, 100, 70, 30, pageNamed(grace.graph, 'Cover')),
      () => grace.deleteSelected(),
      () => grace.movePage(pageNamed(grace.graph, 'More'), 0),
      () => grace.undoAction(),
      () => grace.redoAction()
    ])
      expect(edit).toThrow(PAUSED)
    grace.renameDocument('Mine')
    expect([pagesOf(grace.graph), grace.state.documentName]).toEqual([before, 'Design'])

    await showPage(grace, 'More')
    expect(grace.state.currentPageId).toBe(pageNamed(grace.graph, 'More'))
    // Nothing here says she may only view.
    expect(resolveEditorProfile(grace.state).edits).toBe(true)

    await answer()
    await started
    renameCard('Mine')
    await settle()
    expect(await newcomerSees()).toEqual({
      Cover: ['Mine 240x40', 'Badge 40x40'],
      More: ['Six 40x40', 'Seven 40x40']
    })
  })

  test('an agent’s edit waits, and lands on what the room holds', async () => {
    const { grace, asked, answer, newcomerSees } = await graceOpens()
    void startCloudRoom(grace)
    await until(() => asked() > 0)
    const edit = createFrameTool(grace)
    await settle()
    expect(pagesOf(grace.graph).Cover).toEqual(['Card 40x40', 'Badge 40x40'])

    await answer()
    expect(await edit).not.toHaveProperty('error')
    await settle()
    expect((await newcomerSees()).Cover).toEqual(['Card 240x40', 'Badge 40x40', 'Agent 70x30'])
  })

  test('an agent’s undo waits as well', async () => {
    const { grace, tab, asked, answer } = await graceOpens()
    void startCloudRoom(grace)
    await until(() => asked() > 0)
    let done = false
    const undone = agentUndoes(grace, tab.id).then((result) => {
      done = true
      return result
    })
    await settle()
    expect(done).toBe(false)
    await answer()
    expect(await undone).toEqual({ ok: true, result: { applied: false, label: null } })
  })

  test('an agent’s undo given up while it waits steps nothing', async () => {
    const { grace, card, tab, renameCard } = await graceOpens()
    renameCard('Before')
    const def = expectDefined(
      ALL_TOOLS.find(({ name }) => name === 'update_node'),
      'update_node'
    )
    const figma = makeFigmaFromStore(grace, pageNamed(grace.graph, 'Cover'))
    await runEditorTool({
      store: grace,
      figma,
      def,
      args: { id: card().id, name: 'Agent' },
      source: 'MCP'
    })
    expect(card().name).toBe('Agent')

    const resume = pauseEdits(grace)
    const given = new AbortController()
    const undone = agentUndoes(grace, tab.id, given.signal)
    given.abort()
    await expect(undone).rejects.toThrow()
    resume()
    await settle()
    expect(card().name).toBe('Agent')
  })

  test('what is edited once ten seconds are over goes on top of what the room holds', async () => {
    const { grace, asked, answer, newcomerSees, renameCard } = await graceOpens()
    const slowDown = rushClock()
    void startCloudRoom(grace)
    await until(() => asked() > 0)
    await until(() => !resolveEditorProfile(grace.state).editsPaused)
    slowDown()
    renameCard('Mine')

    await answer()
    expect((await newcomerSees()).Cover).toEqual(['Mine 240x40', 'Badge 40x40'])
  })

  test('a room the server refuses leaves the tab editing on its own', async () => {
    const { grace, card, server, renameCard } = await graceOpens()
    server.ticket = async () => 403
    await startCloudRoom(grace).catch(() => undefined)
    renameCard('Mine')
    expect(card().name).toBe('Mine')
  })
})

test('a new design the server does not have yet stays open for editing', async () => {
  const { grace, card, asked, renameCard } = await graceOpens({ onServer: false })
  void startCloudRoom(grace).catch(() => undefined)
  await until(() => asked() > 0)
  renameCard('Mine')
  expect(card().name).toBe('Mine')
})

test('the wait hears the room’s relay greet the tab, and leave', async () => {
  const relay = await startRelay()
  const documentId = crypto.randomUUID()
  const store = await tabReading('this thread', await storedDesign())
  const heard: boolean[] = []
  const wait = {
    startClock: () => undefined,
    setRelayPresent: (present: boolean) => void heard.push(present),
    end: () => undefined,
    endOutOfReach: () => undefined
  }
  const { session } = openRoom(relay, store, { documentId, name: 'Grace', wait })
  await until(() => session.roomHasDocument())
  expect(heard).toEqual([true])
  await relay.close()
  await until(() => heard.length > 1)
  expect(heard).toEqual([true, false])
})

test('signing in as someone else pauses edits until the room answers them', async () => {
  const { grace, card, server, refreshAccount, asked, answer, holdAgain, renameCard } =
    await graceOpens()
  cleanups.push(watchCloudRooms())
  await until(() => asked() > 0)
  await answer()
  renameCard('Mine')
  await settle()

  holdAgain()
  const before = asked()
  server.userId = 'someone-else'
  await refreshAccount()
  await until(() => asked() > before)
  expect(roomForStore(grace)).toBeUndefined()
  expect(() => renameCard('Lost')).toThrow(PAUSED)

  await answer()
  await until(() => roomForStore(grace)?.settled.value === true)
  renameCard('Theirs')
  expect(card()).toMatchObject({ name: 'Theirs', width: 240 })
})

test('signing out and then in as someone else pauses edits until the room answers them', async () => {
  const { grace, card, server, refreshAccount, asked, answer, holdAgain, renameCard } =
    await graceOpens()
  cleanups.push(watchCloudRooms())
  await until(() => asked() > 0)
  await answer()

  server.userId = null
  await refreshAccount().catch(() => undefined)
  await until(() => roomForStore(grace) === undefined)
  renameCard('Signed out')

  holdAgain()
  const before = asked()
  server.userId = 'someone-else'
  await refreshAccount()
  await until(() => asked() > before)
  expect(() => renameCard('Lost')).toThrow(PAUSED)

  await answer()
  await until(() => roomForStore(grace)?.settled.value === true)
  expect(card()).toMatchObject({ name: 'Signed out', width: 240 })
})

test('what is edited in a room that never answered goes on top of what the next one holds', async () => {
  const { grace, card, server, refreshAccount, letTicketsOut, answer, newcomerSees, renameCard } =
    await graceOpens()
  const next = server.ticket
  // A relay that takes a connection and never speaks.
  const silent = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, self) => (self.upgrade(request) ? undefined : new Response('no')),
    websocket: { message: () => undefined }
  })
  cleanups.push(() => silent.stop(true))
  server.ticket = async () => {
    const ticket = await next()
    return typeof ticket === 'number'
      ? ticket
      : { ...ticket, serverURL: `ws://127.0.0.1:${silent.port}/relay` }
  }
  cleanups.push(watchCloudRooms())
  const slowDown = rushClock()
  letTicketsOut()
  await until(() => roomForStore(grace) !== undefined && !areEditsPaused(grace))
  slowDown()
  renameCard('Unanswered')

  server.ticket = next
  server.userId = 'someone-else'
  await refreshAccount()
  await answer()
  expect(card()).toMatchObject({ name: 'Unanswered', width: 240 })
  expect((await newcomerSees()).Cover).toEqual(['Unanswered 240x40', 'Badge 40x40'])
})

test('what is edited while the server is out of reach goes on top of what the room holds', async () => {
  const { grace, server, refreshAccount, answer, newcomerSees, renameCard } = await graceOpens()
  server.reachable = false
  await refreshAccount().catch(() => undefined)
  cleanups.push(watchCloudRooms())
  await settle()
  renameCard('Offline')
  const badge = topLayer(grace.graph, 'Cover', 'Badge').id
  grace.updateNodeWithUndo(badge, { height: 77 })

  server.reachable = true
  await refreshAccount()
  await answer()
  const both = ['Offline 240x40', 'Badge 40x77']
  expect(pagesOf(grace.graph).Cover).toEqual(both)
  expect((await newcomerSees()).Cover).toEqual(both)
})

test.each([
  ['', false],
  [', though a code preview closed as it was fetched', true]
])(
  'a restored design nobody looks at opens for editing once its room’s time is over%s',
  async (_, previewed) => {
    // The app reads a file in a worker, which this test has none of.
    const read = spyOn(figModule, 'readFigFile').mockImplementation(async (opened: File) =>
      figModule.parseFigFile(await opened.arrayBuffer(), { populate: 'all' })
    )
    cleanups.push(() => read.mockRestore())
    const frames: FrameRequestCallback[] = []
    Object.assign(globalThis, {
      requestAnimationFrame: (draw: FrameRequestCallback) => frames.push(draw),
      cancelAnimationFrame: () => undefined
    })
    cleanups.push(() => {
      Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
      Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
    })
    const { grace, asked, letTicketsOut, answer, newcomerSees } = await graceOpens()
    // The ticket says there is a newer version, which the tab shows before it joins the room.
    letTicketsOut()
    const before = grace.graph
    const restarted = restartCloudRoom(grace)
    if (previewed) {
      grace.replaceGraph(new SceneGraph())
      grace.replaceGraph(before)
    }
    await until(() => grace.graph !== before)
    expect(areEditsPaused(grace)).toBe(true)

    const slowDown = rushClock()
    const edited = createFrameTool(grace)
    expect(await edited).not.toHaveProperty('error')
    slowDown()

    expect(asked()).toBe(1)

    // Someone looks at the tab: its room opens, and takes what the agent did.
    await until(() => {
      for (const draw of frames.splice(0)) draw(0)
      grace.preparationController.acknowledgePresentation(grace.state)
      return asked() > 1
    })
    await answer()
    await restarted
    await settle()
    expect((await newcomerSees()).Cover).toEqual(['Card 240x40', 'Badge 40x40', 'Agent 70x30'])
  }
)

test('a restore pauses edits from before it is fetched, and gives them back when that fails', async () => {
  const { grace, card, server, letTicketsOut, renameCard } = await graceOpens()
  letTicketsOut()
  const asked = createDeferred<undefined>()
  const fetched = createDeferred<undefined>()
  server.download = async () => {
    asked.resolve(undefined)
    await fetched.promise
    return Response.json({ error: { code: 'forbidden' } }, { status: 403 })
  }
  leaveRefusedRoom(grace, { permission: 'edit', canSave: false })
  const rejoined = rejoinRefusedRoom(grace).catch(() => undefined)
  await asked.promise
  expect(() => renameCard('Lost')).toThrow(PAUSED)

  fetched.resolve(undefined)
  await rejoined
  renameCard('Mine')
  expect(card().name).toBe('Mine')
})
