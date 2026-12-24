import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { compact } from 'es-toolkit'

import type { DocumentVersion } from '@open-pencil/cloud/contract'
import * as figModule from '@open-pencil/core/io/formats/fig'
import type { SceneGraph } from '@open-pencil/scene-graph'

import { startCloudRoom, watchCloudRooms } from '@/app/cloud/rooms/live'
import {
  duplicateVersion,
  LatestChangesUnsavedError,
  restoreVersion
} from '@/app/cloud/versions/actions'
import { roomForStore } from '@/app/collab/rooms'
import { areEditsPaused } from '@/app/editor/edit-pause'
import type { EditorStore } from '@/app/editor/session'
import { toast } from '@/app/shell/ui'
import { rememberShown } from '@/app/storage/shown'

import { useAutomationHandlerGlobals } from '#tests/helpers/automation/handlers'
import { cleanups, runCleanups } from '#tests/helpers/collab/cloud'
import { settle, topLayer } from '#tests/helpers/collab/component-tabs'
import { serveDesign, shows } from '#tests/helpers/collab/design-server'
import { pagesOf, storedDesign } from '#tests/helpers/collab/two-pages'
import { clearToasts } from '#tests/helpers/toasts'

useAutomationHandlerGlobals()

beforeEach(() => {
  // The app reads a file in a worker, which this test has none of.
  spyOn(figModule, 'readFigFile').mockImplementation(async (opened: File) =>
    figModule.parseFigFile(await opened.arrayBuffer(), { populate: 'all' })
  )
})
afterEach(async () => {
  await runCleanups()
  clearToasts()
})

const APPROVED = ['Card 300x40', 'Badge 40x40']

/** The stored file with `edit` made to it. */
async function edited(file: Uint8Array, edit: (graph: SceneGraph) => void) {
  const graph = await figModule.parseFigFile(Uint8Array.from(file).buffer, { populate: 'all' })
  edit(graph)
  return figModule.exportFigFile(graph)
}

const card = (graph: SceneGraph) => topLayer(graph, 'Cover', 'Card')
const cover = (store: EditorStore) => pagesOf(store.graph).Cover
const rename = (store: EditorStore, name: string) =>
  store.updateNodeWithUndo(topLayer(store.graph, 'Cover', 'Badge').id, { name })
const inRoom = (store: EditorStore) => roomForStore(store)?.settled.value === true

/** A design in its first version, and the approved one it is about to go back to. */
async function design(options?: Parameters<typeof serveDesign>[1]) {
  const file = await storedDesign()
  const approved = await edited(file, (graph) => graph.updateNode(card(graph).id, { width: 300 }))
  return { approved, ...(await serveDesign(file, options)) }
}

async function join(store: EditorStore) {
  void startCloudRoom(store)
  await shows(() => inRoom(store))
  await settle()
}

/** Waits until the window is in the design's room again and shows its approved version. */
async function movesOn(store: EditorStore) {
  await shows(() => inRoom(store) && card(store.graph).width === 300)
  await settle()
}

type Design = Awaited<ReturnType<typeof design>>

/** The design as the server keeps it, and the copies beside it. */
async function kept(served: Design) {
  const documents = await served.kept()
  return {
    design: documents.find(({ original }) => original)?.pages?.Cover,
    copies: documents.filter(({ original }) => !original).map(({ pages }) => pages?.Cover)
  }
}

describe('a window left open on an older version', () => {
  test('shows the version the design went back to, without a copy or a word', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    served.restore(served.approved)
    await movesOn(window)
    expect(cover(window)).toEqual(APPROVED)
    expect(await kept(served)).toEqual({ design: APPROVED, copies: [] })
    expect(toast.toasts.value).toHaveLength(0)
  })

  test('saves what is edited after that on top of it', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    served.restore(served.approved)
    await movesOn(window)
    rename(window, 'After')
    await window.saveFigFile()
    const wanted = ['Card 300x40', 'After 40x40']
    await until(async () => (await kept(served)).design?.[1] === wanted[1])
    expect(await kept(served)).toEqual({ design: wanted, copies: [] })
  })

  test('takes the name the design has by then, in every window, the room, and the next save', async () => {
    const served = await design()
    const windows = [await served.open(), await served.openAnother()]
    for (const window of windows) await join(window)
    served.rename('Renamed')
    served.restore(served.approved)
    for (const window of windows) await movesOn(window)
    expect(windows.map(({ state }) => state.documentName)).toEqual(['Renamed', 'Renamed'])

    const newcomer = await served.openAnother()
    newcomer.state.documentName = 'Before the room answers'
    await join(newcomer)
    expect(newcomer.state.documentName).toBe('Renamed')

    rename(newcomer, 'After')
    await settle()
    await newcomer.saveFigFile()
    await until(async () => (await kept(served)).design?.[1] === 'After 40x40')
    const saved = await served.kept()
    expect(saved.map(({ name }) => name)).toEqual(['Renamed'])
  })

  test('reads it before it joins, when nobody was signed in as the design went back', async () => {
    const served = await design()
    const window = await served.open()
    cleanups.push(watchCloudRooms())
    await shows(() => inRoom(window))
    await served.signOut()
    await shows(() => roomForStore(window) === undefined)
    served.restore(served.approved)
    await served.signIn()
    await shows(() => inRoom(window))
    await settle()
    expect(cover(window)).toEqual(APPROVED)
    expect(await kept(served)).toEqual({ design: APPROVED, copies: [] })
    expect(toast.toasts.value).toHaveLength(0)

    rename(window, 'After')
    await window.saveFigFile()
    const wanted = ['Card 300x40', 'After 40x40']
    await until(async () => (await kept(served)).design?.[1] === wanted[1])
    expect(await kept(served)).toEqual({ design: wanted, copies: [] })
  })

  test('reads it before it joins, when it was in no room yet', async () => {
    const served = await design()
    const window = await served.open()
    served.restore(served.approved)
    await join(window)
    expect(cover(window)).toEqual(APPROVED)
    expect(await kept(served)).toEqual({ design: APPROVED, copies: [] })
  })

  test('is told from the newer one on this device, before any window joins its room', async () => {
    const served = await design()
    const older = await served.open()
    served.restore(served.approved)
    await served.close(older)
    const window = await served.open()
    expect(cover(window)).toEqual(APPROVED)
    expect(await served.local.getMeta(served.documentId)).toMatchObject({ roomEpoch: 1 })
  })

  test('saves nothing over it on this device, where another window moved on', async () => {
    const served = await design()
    const older = await served.open()
    const window = await served.openAnother()
    served.restore(served.approved)
    await join(window)
    rename(older, 'Older')
    expect(await older.saveFigFile()).toBe(false)
    expect(older.hasUnsavedChanges()).toBe(true)
    expect(await served.copyLayers()).toEqual(APPROVED)

    await join(older)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({
      design: APPROVED,
      copies: [['Card 40x40', 'Older 40x40']]
    })
  })
})

describe('what a window changed while it had no connection', () => {
  test('goes to a copy beside the design, when the design went back meanwhile', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    await served.disconnect()
    await shows(() => window.state.roomKeepsEdits === false)
    rename(window, 'Offline')
    served.restore(served.approved)
    await served.reconnect()
    await movesOn(window)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(cover(window)).toEqual(APPROVED)
    expect(await kept(served)).toEqual({
      design: APPROVED,
      copies: [['Card 40x40', 'Offline 40x40']]
    })
    expect(toast.toasts.value).toHaveLength(1)
  })

  test('goes to a copy when it was made signed out', async () => {
    const served = await design()
    const window = await served.open()
    cleanups.push(watchCloudRooms())
    await shows(() => inRoom(window))
    await served.signOut()
    await shows(() => roomForStore(window) === undefined)
    rename(window, 'Signed out')
    served.restore(served.approved)
    await served.signIn()
    await movesOn(window)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({
      design: APPROVED,
      copies: [['Card 40x40', 'Signed out 40x40']]
    })
  })

  test('goes to a copy when the window was reloaded before it had one', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    await served.disconnect()
    await shows(() => window.state.roomKeepsEdits === false)
    rename(window, 'Offline')
    await window.saveFigFile()
    await served.close(window)
    served.restore(served.approved)
    const reloaded = await served.open()
    expect(cover(reloaded)).toEqual(['Card 40x40', 'Offline 40x40'])
    await served.reconnect()
    await join(reloaded)
    await shows(() => card(reloaded.graph).width === 300)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({
      design: APPROVED,
      copies: [['Card 40x40', 'Offline 40x40']]
    })
  })

  test('goes to a copy when the window was reloaded, though the room left behind had it all', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    rename(window, 'Sent')
    await settle()
    await served.disconnect()
    await shows(() => window.state.roomKeepsEdits === false)
    await window.saveFigFile()
    await served.close(window)
    expect((await served.local.getMeta(served.documentId))?.editsIn).toBe('relay')
    served.restore(served.approved)
    const reloaded = await served.open()
    await served.reconnect()
    await join(reloaded)
    await shows(() => card(reloaded.graph).width === 300)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({
      design: APPROVED,
      copies: [['Card 40x40', 'Sent 40x40']]
    })
  })

  test('goes to one copy when two windows read it from this device', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    await served.disconnect()
    await shows(() => window.state.roomKeepsEdits === false)
    rename(window, 'Offline')
    await window.saveFigFile()
    await served.close(window)
    served.restore(served.approved)
    const windows = [await served.open(), await served.openAnother()]
    await served.reconnect()
    for (const reloaded of windows) {
      await join(reloaded)
      await movesOn(reloaded)
    }
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect((await kept(served)).copies).toEqual([['Card 40x40', 'Offline 40x40']])
  })

  test('goes to a copy of its own for each window', async () => {
    const served = await design()
    const windows = [await served.open(), await served.openAnother()]
    for (const window of windows) await join(window)
    await served.disconnect()
    await shows(() => windows.every(({ state }) => state.roomKeepsEdits === false))
    windows.forEach((window, at) => rename(window, `Window ${at}`))
    served.restore(served.approved)
    await served.reconnect()
    for (const window of windows) await movesOn(window)
    await until(async () => compact((await kept(served)).copies).length === 2)
    const { design: now, copies } = await kept(served)
    expect(now).toEqual(APPROVED)
    expect(copies.map((layers) => layers?.[1]).toSorted()).toEqual([
      'Window 0 40x40',
      'Window 1 40x40'
    ])
  })

  test('goes to a copy when the window closed, and another one moves on', async () => {
    const served = await design()
    const [closing, window] = [await served.open(), await served.openAnother()]
    await join(closing)
    await join(window)
    await served.disconnect()
    await shows(() => !closing.state.roomKeepsEdits && !window.state.roomKeepsEdits)
    rename(closing, 'Closed')
    closing.state.autosaveEnabled = true
    await closing.saveFigFile()
    await served.close(closing)
    served.restore(served.approved)
    await served.reconnect()
    await movesOn(window)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({
      design: APPROVED,
      copies: [['Card 40x40', 'Closed 40x40']]
    })
  })

  test.each([
    ['', { restored: false, knowsFile: true }],
    [', also after both followed the design back', { restored: true, knowsFile: true }],
    [', also when the one left knows no file of its own', { restored: false, knowsFile: false }]
  ])(
    'goes to a copy when the window closed, never over a version saved since%s',
    async (_, { restored, knowsFile }) => {
      const served = await design()
      const [closing, window] = [await served.open(), await served.openAnother()]
      const stopWatching = watchCloudRooms()
      await shows(() => inRoom(closing) && inRoom(window))
      if (restored) {
        served.restore(served.approved)
        for (const each of [closing, window]) await movesOn(each)
      }
      const [base] = cover(closing)
      await served.signOut()
      await shows(() => !roomForStore(closing) && !roomForStore(window))
      stopWatching()
      rename(closing, 'Closed')
      await closing.saveFigFile()
      await served.close(closing)
      // As when the closed window saved while this one was putting a newer version on the device.
      if (!knowsFile) rememberShown(window.graph, served.documentId, { local: null })
      served.saveElsewhere(served.approved)

      await served.signIn()
      await join(window)
      await until(async () => (await kept(served)).copies[0] !== undefined)
      await until(
        async () => (await served.local.getMeta(served.documentId))?.syncStatus === 'synced'
      )
      expect((await kept(served)).copies).toEqual([[base, 'Closed 40x40']])
      expect((await served.history()).map(({ Cover }) => Cover?.[1])).not.toContain('Closed 40x40')
    }
  )

  test('goes to a copy with the name the design has by then', async () => {
    const served = await design()
    const window = await served.open()
    await join(window)
    await served.disconnect()
    await shows(() => window.state.roomKeepsEdits === false)
    rename(window, 'Offline')
    served.rename('Renamed')
    served.restore(served.approved)
    await served.reconnect()
    await movesOn(window)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(window.state.documentName).toBe('Renamed')
    expect((await served.deviceCopies())[0]?.name).toStartWith('Renamed')
  })

  test('goes to a copy when it was read from this device, though the room is the same', async () => {
    const served = await design()
    const window = await served.open()
    const stopWatching = watchCloudRooms()
    await shows(() => inRoom(window))
    await served.signOut()
    await shows(() => roomForStore(window) === undefined)
    rename(window, 'Signed out')
    await window.saveFigFile()
    stopWatching()
    await served.close(window)
    const reloaded = await served.open()
    expect(cover(reloaded)).toEqual(['Card 40x40', 'Signed out 40x40'])
    await served.signIn()
    await join(reloaded)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect((await kept(served)).copies).toEqual([['Card 40x40', 'Signed out 40x40']])
  })

  test('goes on in the design when it is still in the same room', async () => {
    const served = await design()
    const window = await served.open()
    cleanups.push(watchCloudRooms())
    await shows(() => inRoom(window))
    await served.signOut()
    await shows(() => roomForStore(window) === undefined)
    rename(window, 'Signed out')
    await served.signIn()
    await shows(() => inRoom(window))
    await settle()
    expect(cover(window)).toEqual(['Card 40x40', 'Signed out 40x40'])
    expect((await kept(served)).copies).toEqual([])
    expect(toast.toasts.value).toHaveLength(0)
  })
})

test('an edit no version held as the design went back goes to a copy', async () => {
  const served = await design()
  const window = await served.open()
  await join(window)
  rename(window, 'Last minute')
  await settle()
  served.restore(served.approved)
  await movesOn(window)
  await until(async () => (await kept(served)).copies[0] !== undefined)
  expect(await kept(served)).toEqual({
    design: APPROVED,
    copies: [['Card 40x40', 'Last minute 40x40']]
  })
})

describe('a window that can’t move on at once', () => {
  const MINE = ['Card 40x40', 'Mine 40x40']

  /** A window with an edit no version holds, whose design goes back once `fail` had its way. */
  async function goesBack(fail: (served: Design) => void) {
    const served = await design()
    const window = await served.open()
    await join(window)
    rename(window, 'Mine')
    await settle()
    fail(served)
    served.restore(served.approved)
    return { served, window }
  }

  test('keeps its document while the newer one can’t be read, and makes one copy after', async () => {
    const { served, window } = await goesBack((design) => design.refuseDownloads(true))
    await shows(() => roomForStore(window) === undefined && !areEditsPaused(window))
    expect(cover(window)).toEqual(MINE)
    expect(await served.deviceCopies()).toEqual([])

    served.refuseDownloads(false)
    await movesOn(window)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({ design: APPROVED, copies: [MINE] })
  })

  test('counts its edits as unsaved again when another window saved for it', async () => {
    const served = await design()
    const windows = [await served.open(), await served.openAnother()]
    for (const window of windows) await join(window)
    const window = windows.find(({ state }) => !state.autosaveEnabled)
    if (!window) throw new Error('Expected one of the two to leave saving to the other')
    rename(window, 'Mine')
    await settle()
    expect(window.hasUnsavedChanges()).toBe(false)

    served.refuseTickets(true)
    served.restore(served.approved)
    await shows(() => roomForStore(window) === undefined && window.hasUnsavedChanges())
    expect(cover(window)).toEqual(MINE)

    served.refuseTickets(false)
    for (const each of windows) await movesOn(each)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    const { design: now, copies } = await kept(served)
    expect(now).toEqual(APPROVED)
    for (const copy of compact(copies)) expect(copy).toEqual(MINE)
  })

  test('keeps its document while the copy can’t be made, and makes it after', async () => {
    let write: { mockRestore(): void } | undefined
    const { served, window } = await goesBack(({ local }) => {
      write = spyOn(local, 'writeCanvas').mockRejectedValue(new Error('The disk is full'))
    })
    await shows(() => roomForStore(window) === undefined && !areEditsPaused(window))
    expect(cover(window)).toEqual(MINE)

    write?.mockRestore()
    await movesOn(window)
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect(await kept(served)).toEqual({ design: APPROVED, copies: [MINE] })
  })

  test('keeps the copy on this device while the server takes none', async () => {
    const { served, window } = await goesBack((design) => design.refuseUploads())
    await movesOn(window)
    expect((await served.deviceCopies()).map(({ pages }) => pages?.Cover)).toEqual([MINE])
    expect((await kept(served)).design).toEqual(APPROVED)
    expect(toast.toasts.value).toHaveLength(1)
  })
})

describe('restoring a version from the history', () => {
  const versionOf = ({ versionId }: Design): DocumentVersion => ({
    id: versionId,
    revisionId: crypto.randomUUID(),
    kind: 'named',
    name: 'Approved',
    description: null,
    createdAt: new Date().toISOString(),
    createdBy: { id: 'grace', name: 'Grace' },
    restoredFromVersionId: null,
    current: false
  })

  async function withLatestEdit() {
    const served = await design()
    served.offerVersion(served.approved)
    const window = await served.open()
    await join(window)
    rename(window, 'Latest')
    await settle()
    return { served, window }
  }

  test('saves the latest changes first, so the history has them and no copy is made', async () => {
    const { served, window } = await withLatestEdit()
    void restoreVersion(window, versionOf(served))
    await movesOn(window)
    expect(await kept(served)).toEqual({ design: APPROVED, copies: [] })
    expect((await served.history()).map(({ Cover }) => Cover?.[1])).toContain('Latest 40x40')
    expect(toast.toasts.value).toHaveLength(0)
  })

  test('says so without a connection, and restores nothing once it is back', async () => {
    const { served, window } = await withLatestEdit()
    const network = Object.getOwnPropertyDescriptor(navigator, 'onLine')
    cleanups.push(() => {
      if (network) Object.defineProperty(navigator, 'onLine', network)
      else Reflect.deleteProperty(navigator, 'onLine')
    })
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
    await served.disconnect()
    await expect(restoreVersion(window, versionOf(served))).rejects.toBeInstanceOf(
      LatestChangesUnsavedError
    )

    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
    await served.reconnect()
    await settle()
    expect(served.requests.filter((request) => request.endsWith('/restore'))).toEqual([])
    expect(cover(window)).toEqual(['Card 40x40', 'Latest 40x40'])
  })

  test('changes nothing when they can’t be saved, while a version still opens as a copy', async () => {
    const { served, window } = await withLatestEdit()
    served.refuseUploads()
    await expect(restoreVersion(window, versionOf(served))).rejects.toBeInstanceOf(
      LatestChangesUnsavedError
    )
    expect(served.requests.filter((request) => request.endsWith('/restore'))).toEqual([])
    expect(inRoom(window)).toBe(true)
    expect(cover(window)).toEqual(['Card 40x40', 'Latest 40x40'])

    void duplicateVersion(window, versionOf(served), 'Design (copy)')
    await until(async () => (await kept(served)).copies[0] !== undefined)
    expect((await kept(served)).copies).toEqual([APPROVED])
  })
})

test('someone who may only view the design reads the newer version, with no copy', async () => {
  const served = await design({ permission: 'view', role: 'viewer' })
  const window = await served.open()
  await join(window)
  served.restore(served.approved)
  await shows(() => card(window.graph).width === 300)
  expect(await kept(served)).toEqual({ design: APPROVED, copies: [] })
  expect(toast.toasts.value).toHaveLength(0)
})

/** Waits for what the server holds, which a test can only ask. */
async function until(condition: () => Promise<boolean>) {
  while (!(await condition())) await settle()
}
