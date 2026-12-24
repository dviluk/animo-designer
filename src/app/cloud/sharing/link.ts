import { useLocalStorage } from '@vueuse/core'
import { ref, shallowRef, watch } from 'vue'

import {
  CloudAPIError,
  cloudTicketRelayJoin,
  createCloudAPIClient,
  downloadCloudDocument,
  sharedCloudRoomImages
} from '@open-pencil/cloud/client'
import type { CollaborationTicket, DocumentDownload } from '@open-pencil/cloud/contract'
import { randomHex } from '@open-pencil/std/random'

import { useCollabIdentity } from '@/app/collab/identity'
import type { EditorStore } from '@/app/editor/session'
import { documentOf } from '@/app/editor/stand-in'
import { storageFetch } from '@/app/integrations/storage/s3/fetch'
import { rememberShown, shownDocument } from '@/app/storage/shown'
import {
  allTabs,
  closeTab,
  getTabForStore,
  onTabDocumentReplaced,
  openFileInNewTab,
  reloadFileInTab
} from '@/app/tabs'
import { IS_BROWSER } from '@/constants'

import { cloudShareLinkTabs, rememberShareLinkTab } from '../reports/tabs'
import { isShutOut, joinLater, stopJoiningLater } from '../rooms/approach'
import {
  leaveClosedRoom,
  leaveCloudRoom,
  leaveShutOut,
  openCloudDocumentRoom,
  stopWithTab
} from '../rooms/live'
import { keepUnsentChanges, keepWindowChanges, rememberRoom } from '../rooms/newer-version'
import { awaitRoom, awaitRoomAfter, type RoomWait } from '../rooms/wait'
import { normalizeCloudServerURL } from '../servers/address'
import { cloudServers } from '../servers/store'
import { cloudFetch, cloudServerFetch, discoverCloudServer } from '../sessions/connection'

/** Who this browser is to rooms it joins from links, kept so a guest stays the same person. */
const guestId = IS_BROWSER
  ? useLocalStorage('open-pencil:cloud-guest-id', randomHex(16))
  : ref(randomHex(16))

export type CloudShareLink = { shareId: string; server: string; secret: string }

/** The API client for a link's server, carrying this app's session with it when there is one. */
export async function shareLinkClient(link: CloudShareLink) {
  const url = normalizeCloudServerURL(link.server)
  if (!url) throw new TypeError('The link names no server')
  const discovery = await discoverCloudServer(url)
  const server = cloudServers.value.find((candidate) => candidate.url === url)
  const client = createCloudAPIClient(discovery.apiURL, {
    fetch: server ? cloudServerFetch(server.id) : cloudFetch
  })
  return { client, discovery, serverId: server?.id ?? null }
}

/** Who this browser is to a link's server as a guest. */
export function cloudGuestId(): string {
  return guestId.value
}

/** A tab a guest views from a link, and whether signing in would let them edit it. */
export type CloudGuestLinkTab = { link: CloudShareLink; canEditSignedIn: boolean }

/** Tabs viewing a link without an account, for the status beside the name. */
export const cloudGuestLinkTabs = shallowRef<ReadonlyMap<EditorStore, CloudGuestLinkTab>>(new Map())

function setGuestLinkTab(store: EditorStore, tab: CloudGuestLinkTab | null): void {
  const next = new Map(cloudGuestLinkTabs.value)
  if (tab) {
    if (!next.has(store)) {
      const stopWatching = watch(allTabs, () => {
        if (getTabForStore(store)) return
        stopWatching()
        setGuestLinkTab(store, null)
      })
    }
    next.set(store, tab)
  } else next.delete(store)
  cloudGuestLinkTabs.value = next
}

// A tab that opens another file no longer shows the link's document.
onTabDocumentReplaced((store) => {
  if (cloudGuestLinkTabs.value.has(store)) setGuestLinkTab(store, null)
})

/**
 * Closes the guest tabs of a link once it opened again with an account, so the signed-in tab
 * replaces the view-only one. They never save, so nothing is lost.
 */
async function closeGuestTabsOf(shareId: string, except: EditorStore): Promise<void> {
  // The signed-in copy may have opened in the guest's own tab, which stays, now signed in.
  setGuestLinkTab(except, null)
  for (const [store, tab] of cloudGuestLinkTabs.value) {
    const open = getTabForStore(store)
    if (store === except || tab.link.shareId !== shareId || !open) continue
    setGuestLinkTab(store, null)
    await closeTab(open.id, 'discard')
  }
}

/** The file of a shared document's revision. */
async function sharedFile(shared: DocumentDownload): Promise<File> {
  const bytes = await downloadCloudDocument(shared, (input, init) => storageFetch(input, init))
  return new File([Uint8Array.from(bytes)], `${shared.document.name}.fig`, {
    type: 'application/octet-stream'
  })
}

/**
 * Opens a document someone shared by link: its latest revision in a tab of its own, then its
 * room with the link's permission. The tab is a copy that never saves to the server; edits reach
 * the document through the room. Requests carry this app's session with the server when it has
 * one, since a server may let only people signed in to it follow links. Returns `sign-in` when
 * the server asks for that.
 */
export async function openCloudShareLink(link: CloudShareLink): Promise<'opened' | 'sign-in'> {
  const { client, discovery } = await shareLinkClient(link)
  const input = {
    secret: link.secret,
    guestName: useCollabIdentity().name.value,
    guestId: guestId.value
  }
  let shared: Awaited<ReturnType<typeof client.getSharedDocument>>
  try {
    shared = await client.getSharedDocument(link.shareId, input)
  } catch (error) {
    if (error instanceof CloudAPIError && error.status === 401) return 'sign-in'
    throw error
  }
  const { document, resolution } = shared
  const store = await openFileInNewTab(await sharedFile(document))
  rememberShareLinkTab(store, link)
  rememberShown(store.graph, document.document.id, {
    revision: document.revisionId,
    // The link names the room it was made in, which servers that say no more leave to go by.
    roomEpoch: document.roomEpoch ?? resolution.roomEpoch
  })
  const wait = discovery.capabilities.collaboration ? awaitRoom(store) : undefined
  wait?.startClock()
  // The copy may open in a reused tab still in this link's room as a guest, whose ticket would
  // hold it to the guest's permission; it joins again below with this one's.
  leaveCloudRoom(store)
  if (resolution.principal.kind === 'user') await closeGuestTabsOf(link.shareId, store)
  else if (resolution.permission === 'view') {
    setGuestLinkTab(store, { link, canEditSignedIn: resolution.linkPermission === 'edit' })
  }
  // Without a room nothing else sets the permission, and a reused tab may have been view-only.
  store.setReadOnly(resolution.permission === 'view')
  if (wait)
    await joinShareRoom({ store, link, client, input, documentId: resolution.documentId }, wait)
  return 'opened'
}

/** A tab that shows a link's document, and what it asks the server for it with. */
interface ShareTab {
  store: EditorStore
  link: CloudShareLink
  client: Awaited<ReturnType<typeof shareLinkClient>>['client']
  input: { secret: string; guestName: string; guestId: string }
  documentId: string
}

/**
 * Shows the newest version of a link's document in its tab once the document moved on to the room
 * at `roomEpoch`. What only this tab changed goes to an unsaved tab first, since a link gives no
 * place to save it.
 */
async function showNewerShared(
  { store, link, client, input, documentId }: ShareTab,
  roomEpoch: number
): Promise<void> {
  const { document } = await client.getSharedDocument(link.shareId, input)
  const file = await sharedFile(document)
  await keepWindowChanges(store, null, { documentId, name: document.document.name })
  const guest = cloudGuestLinkTabs.value.get(store)
  await reloadFileInTab(store, file, () => {
    // It is still the link's document, though it replaced the one the tab had.
    rememberShareLinkTab(store, link)
    if (guest) setGuestLinkTab(store, guest)
    rememberShown(store.graph, documentId, {
      revision: document.revisionId,
      roomEpoch: document.roomEpoch ?? roomEpoch
    })
  })
}

/** Whether the link no longer opens its document for this person, however often it is asked. */
const isTurnedAway = (error: unknown) =>
  isShutOut(error) || (error instanceof CloudAPIError && error.status === 401)

/** Each link tab's latest room join; one that a newer join or another document replaced is stale. */
const shareJoins = new WeakMap<EditorStore, symbol>()

/**
 * Puts a link's tab into the document's room with the access its ticket grants. The tab joins
 * again when that access changes, as when the owner fills or frees their storage, or when the
 * document is restored to a version and moves to a new room. A join that a newer one, or another
 * document in the tab, overtook while its ticket was on the way does nothing. A join that fails is
 * tried again, unless the link no longer opens the document. `begun` is the tab's wait for the
 * room, which this ends unless the room it opens does.
 */
async function joinShareRoom(tab: ShareTab, begun: RoomWait): Promise<void> {
  const { store, link, client, input, documentId } = tab
  let wait = begun
  const join = Symbol('share room join')
  shareJoins.set(store, join)
  const current = () =>
    shareJoins.get(store) === join &&
    getTabForStore(store) !== undefined &&
    cloudShareLinkTabs.value.get(store) === link
  const nextTicket = () => client.getSharedCollaborationTicket(link.shareId, input)
  /** Whether the document moved on to a version the tab doesn't show, whose room `ticket` opens. */
  const isBehind = ({ roomEpoch }: CollaborationTicket) =>
    shownDocument(documentOf(store), documentId)?.roomEpoch !== roomEpoch
  let first: CollaborationTicket
  try {
    first = await nextTicket()
    while (current() && isBehind(first)) {
      const { roomEpoch } = first
      wait = await awaitRoomAfter(store, wait, () => showNewerShared(tab, roomEpoch))
      first = await nextTicket()
    }
    if (current() && first.permission === 'view') await keepUnsentChanges(store, documentId)
  } catch (error) {
    wait.end()
    if (!current()) return
    console.warn('[Cloud] Joining the shared document’s room failed:', error)
    // Read-only meanwhile, rather than take edits nobody receives.
    store.setReadOnly(true)
    if (isTurnedAway(error)) return leaveShutOut(store, documentId)
    // Only this tab has them until it is in a room again, so closing it asks.
    if (shownDocument(documentOf(store), documentId)?.leftUnsaved) store.markDocumentChanged()
    joinLater(store, { moving: true, rereads: false }, error, async () => {
      if (current()) await joinShareRoom(tab, awaitRoom(store))
    })
    return
  }
  if (!current() || first.provider !== 'relay' || !first.serverURL) {
    wait.end()
    return
  }
  // After a change of access the clock starts here: until the ticket came it was unknown.
  wait.startClock()
  const room = openCloudDocumentRoom(store, {
    roomId: first.roomId,
    transport: cloudTicketRelayJoin(first.serverURL, first, nextTicket, {
      onRestored: () => {
        if (!current()) return
        // The old session ends before the next ticket is asked for, and the tab takes no
        // edits until the new room says what it may do and holds.
        const next = awaitRoom(store)
        leaveCloudRoom(store)
        void joinShareRoom(tab, next)
      },
      isTurnedAway,
      // A guest has no account to save with.
      onRefused: (code) =>
        void leaveClosedRoom(store, code, {
          documentId,
          permission: first.permission,
          canSave: false,
          nextTicket,
          isTurnedAway
        }).catch((error: unknown) => console.warn('[Cloud] Leaving the document failed:', error))
    }),
    permission: first.permission,
    readOnly: first.readOnly,
    guest: true,
    images: sharedCloudRoomImages({
      client,
      shareId: link.shareId,
      share: input,
      objectFetch: storageFetch
    }),
    wait
  })
  stopWithTab(store, room)
  stopJoiningLater(store)
  await rememberRoom(store, documentId, first.roomEpoch, room.session)
}
