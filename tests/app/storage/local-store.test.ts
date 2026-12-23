import 'fake-indexeddb/auto'
import { describe, expect, test } from 'bun:test'

import { expectDefined } from '@open-pencil/test-support/assert'

import {
  createMemoryLocalCanvasStore,
  NewerLocalCopyError,
  resetLocalCanvasStoreForTests
} from '@/app/storage/local-store'
import { createIdbLocalCanvasStore } from '@/app/storage/local-store/idb'
describe('local canvas store (memory)', () => {
  test('writes and reads fig bytes outside localStorage', async () => {
    const store = createMemoryLocalCanvasStore()
    resetLocalCanvasStoreForTests(store)
    const fig = new Uint8Array([1, 2, 3, 4, 5])
    const meta = await store.writeCanvas({
      id: 'c1',
      providerId: 's3-compatible',
      name: 'Demo',
      figBytes: fig
    })
    expect(meta.revision).toBe(1)
    expect(meta.syncStatus).toBe('pending')
    expect(meta.hasFig).toBe(true)

    const read = expectDefined(await store.readFig('c1'))
    expect([...read]).toEqual([1, 2, 3, 4, 5])

    const list = await store.listMetas()
    expect(list.map((m) => m.id)).toEqual(['c1'])
  })

  test('increments revision and hides tombstones from list', async () => {
    const store = createMemoryLocalCanvasStore()
    await store.writeCanvas({
      id: 'c1',
      providerId: 's3-compatible',
      name: 'A',
      figBytes: new Uint8Array([9])
    })
    const second = await store.writeCanvas({
      id: 'c1',
      providerId: 's3-compatible',
      name: 'A2',
      figBytes: new Uint8Array([9, 9])
    })
    expect(second.revision).toBe(2)
    await store.tombstone('c1')
    expect((await store.listMetas(false)).length).toBe(0)
    expect((await store.listMetas(true)).length).toBe(1)
  })

  test('rejects stale revision-conditional metadata updates', async () => {
    const store = createMemoryLocalCanvasStore()
    await store.writeCanvas({
      id: 'conditional',
      providerId: 's3-compatible',
      name: 'Draft',
      figBytes: new Uint8Array([1])
    })

    expect(
      await store.updateMeta('conditional', { syncStatus: 'synced' }, { expectedRevision: 0 })
    ).toBeNull()
    expect((await store.getMeta('conditional'))?.syncStatus).toBe('pending')
  })

  test('upsertIndexMeta does not require fig body', async () => {
    const store = createMemoryLocalCanvasStore()
    const meta = await store.upsertIndexMeta({
      id: 'remote-1',
      providerId: 's3-compatible',
      name: 'From bucket',
      updatedAt: '2026-01-01T00:00:00.000Z',
      syncStatus: 'synced',
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      lastSyncError: null,
      hasFig: false
    })
    expect(meta.hasFig).toBe(false)
    expect(await store.readFig('remote-1')).toBeNull()
  })
})

describe('local canvas store (IndexedDB)', () => {
  test('serializes concurrent writes into distinct revisions', async () => {
    const store = createIdbLocalCanvasStore()
    const id = `concurrent-${crypto.randomUUID()}`
    const writes = await Promise.all([
      store.writeCanvas({
        id,
        providerId: 's3-compatible',
        name: 'First',
        figBytes: new Uint8Array([1])
      }),
      store.writeCanvas({
        id,
        providerId: 's3-compatible',
        name: 'Second',
        figBytes: new Uint8Array([2])
      })
    ])

    expect(writes.map((meta) => meta.revision).sort()).toEqual([1, 2])
    expect((await store.getMeta(id))?.revision).toBe(2)
  })
})

describe.each([
  ['memory', createMemoryLocalCanvasStore],
  ['IndexedDB', createIdbLocalCanvasStore]
] as const)('local canvas covers (%s)', (_kind, createStore) => {
  test('keeps the cover a write drew for its revision until a write without one', async () => {
    const store = createStore()
    const write = (coverBytes?: Uint8Array) =>
      store.writeCanvas({
        id: 'covered',
        providerId: 'openpencil-cloud',
        name: 'Covered',
        figBytes: new Uint8Array([1]),
        coverBytes
      })

    const first = await write(new Uint8Array([7, 7]))
    expect([...expectDefined(await store.readCover('covered', first.revision))]).toEqual([7, 7])
    // Another revision's file never goes up with this cover.
    expect(await store.readCover('covered', first.revision + 1)).toBeNull()
    // A later file without a cover must not go up with the earlier file's.
    const second = await write()
    expect(await store.readCover('covered', second.revision)).toBeNull()

    const third = await write(new Uint8Array([8]))
    await store.remove('covered')
    expect(await store.readCover('covered', third.revision)).toBeNull()
  })
})

describe.each([
  ['memory', createMemoryLocalCanvasStore],
  ['IndexedDB', createIdbLocalCanvasStore]
])('a window that saves over this device’s copy (%s)', (_, createStore) => {
  /** This device's copy of a document in its room at epoch 1, and a window's save over it. */
  async function copyInRoom() {
    const store = createStore()
    const id = crypto.randomUUID()
    const place = { id, providerId: 'cloud', name: 'Design' } as const
    const newer = new Uint8Array([2])
    const { revision } = await store.writeCanvas({ ...place, roomEpoch: 1, figBytes: newer })
    return {
      revision,
      save: (shown: { roomEpoch: number | null; local: number | null }) =>
        store.writeCanvas({ ...place, shown, figBytes: new Uint8Array([1]) }),
      bytes: async () => [...expectDefined(await store.readFig(id))],
      meta: async () => expectDefined(await store.getMeta(id))
    }
  }

  test('is refused when the copy moved on to a later room, and leaves it as it was', async () => {
    const { revision, save, bytes, meta } = await copyInRoom()
    await expect(save({ roomEpoch: 0, local: revision })).rejects.toBeInstanceOf(
      NewerLocalCopyError
    )
    await expect(save({ roomEpoch: null, local: null })).rejects.toBeInstanceOf(NewerLocalCopyError)
    expect(await bytes()).toEqual([2])
    expect(await meta()).toMatchObject({ revision, roomEpoch: 1 })
  })

  test('saves in the copy’s room, and on the very copy it read', async () => {
    const { revision, save, bytes, meta } = await copyInRoom()
    const saved = await save({ roomEpoch: null, local: revision })
    expect(await meta()).toMatchObject({ roomEpoch: 1 })
    await save({ roomEpoch: 1, local: saved.revision })
    expect(await bytes()).toEqual([1])
  })
})
