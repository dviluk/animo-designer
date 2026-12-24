import { effectScope, onScopeDispose, shallowRef, watch } from 'vue'

import { cloudRoomImages, cloudTicketRelayJoin } from '@open-pencil/cloud/client'
import { type CollaborationTicket, RELAY_CLOSE } from '@open-pencil/cloud/contract'
import { type JoinCollabRoom, RELAY_SERVER_PEER, type RoomImageStore } from '@open-pencil/collab'
import { messageStores } from '@open-pencil/vue/i18n'

import { beginHoldingEdits, dropHeldEdits } from '@/app/collab/held-edits'
import { leaveRoom, openDocumentRoom, roomForStore } from '@/app/collab/rooms'
import type { RoomIdentity } from '@/app/collab/session'
import { pauseEdits } from '@/app/editor/edit-pause'
import type { EditorStore } from '@/app/editor/session'
import { documentOf, showDocument } from '@/app/editor/stand-in'
import { storageFetch } from '@/app/integrations/storage/s3/fetch'
import { toast } from '@/app/shell/ui'
import { leaveShownRoom, rememberShown, shownDocument } from '@/app/storage/shown'
import { dropCanvasUploads } from '@/app/storage/sync'
import { allTabs, getTabForStore, getTabsSnapshot } from '@/app/tabs'

import { cloudCommentsChanged } from '../comments/followers'
import { isCloudBinding } from '../documents/status'
import { cloudConnection, cloudConnections, type CloudSessionState } from '../sessions/connection'
import { cloudShareTarget } from '../sharing/document'
import { versionsChanged } from '../versions/history'
import { serveRoomAgentTools } from './agent-tools'
import { isShutOut, joinLater, stopJoiningLater, ticketToJoin, type RoomApproach } from './approach'
import { accountRoomIdentity } from './identity'
import { keepFileLeftHere, keepWindowChanges, rememberRoom } from './newer-version'
import { followRelay } from './relay'
import { electCloudSaver, followSaver } from './saver'
import { shareRoomUploads, uploadStoredDocument } from './upload'
import { awaitRoom, waitForTicket, type RoomWait } from './wait'

/** Each Cloud tab's permission in its room, for the status beside the name. */
export const cloudRoomPermissions = shallowRef<ReadonlyMap<EditorStore, 'edit' | 'view'>>(new Map())
/**
 * Tabs that view their room only because the document's owner holds their whole storage
 * allowance, for the status beside the name to say so and how to get editing back.
 */
export const cloudRoomsAtStorageLimit = shallowRef<ReadonlySet<EditorStore>>(new Set())
/** Tabs the relay turned away for good, for the status beside the name; they do not rejoin on their own. */
export const cloudRoomsRefused = shallowRef<ReadonlySet<EditorStore>>(new Set())
const starting = new WeakSet<EditorStore>()

function setPermission(store: EditorStore, permission: 'edit' | 'view' | null) {
  const next = new Map(cloudRoomPermissions.value)
  if (permission) next.set(store, permission)
  else next.delete(store)
  cloudRoomPermissions.value = next
}

function setAtStorageLimit(store: EditorStore, atLimit: boolean) {
  const next = new Set(cloudRoomsAtStorageLimit.value)
  if (atLimit) next.add(store)
  else next.delete(store)
  cloudRoomsAtStorageLimit.value = next
}

/**
 * Puts a stored document's tab into its room: an empty room takes this tab's document once the
 * relay has answered, one editor saves for everyone, and a viewer never saves.
 */
export function openCloudDocumentRoom(
  store: EditorStore,
  options: {
    roomId: string
    transport: JoinCollabRoom
    permission: 'edit' | 'view'
    /** Why a tab that could edit only views: its owner holds their whole storage allowance. */
    readOnly?: 'storage-limit'
    /** A guest from a link edits but has no account to save with. */
    guest?: boolean
    /**
     * Whether the document is still in this room; false once it was restored to a version, when
     * the room is left for `onRestored` to move the tab on.
     */
    roomIsCurrent?: () => Promise<boolean>
    onRestored?: () => void
    /** How the saver gets the document onto the server; the tab's own upload unless a test stands in. */
    uploadNow?: () => Promise<boolean>
    /** Who the tab is in the room; the device's own identity unless an account names it. */
    identity?: RoomIdentity
    /** Where the room keeps its images: the document's workspace, so the room names them. */
    images?: RoomImageStore
    /** The tab's wait for this room, which ends once the room says what it holds or is left. */
    wait?: RoomWait
  }
) {
  const canEdit = options.permission === 'edit'
  const canSave = canEdit && !options.guest
  const session = openDocumentRoom(
    store,
    options.roomId,
    options.transport,
    options.identity,
    options.images,
    canEdit
  )
  // Everything the room follows lives in one scope, so stopping it leaves nothing behind.
  const scope = effectScope(true)
  const uploads = scope.run(() => {
    setPermission(store, options.permission)
    setAtStorageLimit(store, options.readOnly === 'storage-limit')
    // A viewer sees the room's edits and makes none, as Figma's view-only files do.
    store.setReadOnly(!canEdit)
    if (!canSave) store.state.autosaveEnabled = false
    onScopeDispose(() => {
      setPermission(store, null)
      setAtStorageLimit(store, false)
      store.setReadOnly(false)
    })
    const { wait } = options
    if (wait) {
      const endSettled = (settled: boolean) => {
        if (settled) wait.end()
      }
      watch(session.settled, endSettled, { immediate: true, flush: 'sync' })
      const relayIs = (present: boolean) => (peerId: string) => {
        if (peerId === RELAY_SERVER_PEER) wait.setRelayPresent(present)
      }
      onScopeDispose(session.onPeerJoin(relayIs(true)))
      onScopeDispose(session.onPeerLeave(relayIs(false)))
      onScopeDispose(() => wait.end())
    }
    followRelay(store, session)
    // Someone named, renamed, or saved a checkpoint anywhere: an open history loads it again.
    onScopeDispose(session.onVersionsChanged(() => versionsChanged(store)))
    // Someone changed a comment thread: the tab fetches it from the server, which keeps them.
    onScopeDispose(session.onCommentsChanged((threadId) => cloudCommentsChanged(store, threadId)))
    const stopSynced = session.onSynced((peerId) => {
      if (peerId !== RELAY_SERVER_PEER) return
      stopSynced()
      if (!canEdit || session.roomHasDocument()) return
      // What is stored is asked of the design, not of a preview shown over it.
      showDocument(store)
      // The tab's document is the stored revision unless it was edited first.
      session.shareDocument({ stored: !store.hasUnsavedChanges() })
    })
    onScopeDispose(stopSynced)
    // A tab the relay put out is alone in its room till it leaves, which makes it no saver.
    const maySave = () => canSave && !cloudRoomsRefused.value.has(store)
    // Unsure whether the document moved on, the saver waits rather than overwrite a restore.
    const saving = followSaver(store, session, maySave, async () => {
      const current = options.roomIsCurrent ? await options.roomIsCurrent().catch(() => null) : true
      if (current === false) options.onRestored?.()
      return current === true
    })
    const shared = shareRoomUploads(session.upload, {
      saving,
      saverPeer: () => {
        const elected = electCloudSaver(session.presence(), { clientId: session.clientId, canSave })
        return elected === null || elected === session.clientId
          ? null
          : (session.peerForClient(elected) ?? null)
      },
      upload: options.uploadNow ?? (() => uploadStoredDocument(store))
    })
    onScopeDispose(() => shared.stop())
    // Apps the person connected run design tools through a tab where they edit, signed in.
    if (canSave) {
      const tools = serveRoomAgentTools(session.agentTools, {
        store: () => store,
        onPeerJoin: (handler) => session.onPeerJoin(handler)
      })
      onScopeDispose(() => tools.stop())
    }
    return shared
  })
  if (!uploads) throw new Error('The room could not start')
  return {
    session,
    /** Whether the server now holds the room's document with every edit this tab has seen. */
    upload: uploads.upload,
    stop: () => scope.stop()
  }
}

type LiveRoom = Pick<ReturnType<typeof openCloudDocumentRoom>, 'stop' | 'upload'>

/**
 * Each tab's live Cloud room, stopped when the tab closes or the room starts over, with the
 * watcher that notices the tab closing, which leaving the room stops as well.
 */
const liveRooms = new Map<EditorStore, { room: LiveRoom; stopWatching: () => void }>()
/** The server and account each tab joined its room as, so a change of account joins again. */
const joinedAs = new WeakMap<EditorStore, { serverId: string; accountId: string | null }>()

/** Each refused tab's watch for its closing, which forgets the refusal with the tab. */
const refusalWatches = new Map<EditorStore, () => void>()

function setRefused(store: EditorStore, refused: boolean) {
  refusalWatches.get(store)?.()
  refusalWatches.delete(store)
  const next = new Set(cloudRoomsRefused.value)
  if (refused) {
    next.add(store)
    refusalWatches.set(
      store,
      watch(allTabs, () => {
        if (!getTabForStore(store)) setRefused(store, false)
      })
    )
  } else next.delete(store)
  cloudRoomsRefused.value = next
}

/**
 * The relay turned the tab away for good, so it leaves the room and nothing waits on it. A viewer
 * stays read-only. An editor that can save takes its saving back: a tab that was not the room's
 * saver had its edits counted as saved by the room, so it uploads the document as it stands, and
 * a newer save from someone else comes back as a conflict to resolve rather than being lost.
 */
export function leaveRefusedRoom(
  store: EditorStore,
  room: { permission: 'edit' | 'view'; canSave: boolean }
): void {
  setRefused(store, true)
  leaveCloudRoom(store)
  dropHeldEdits(store)
  if (room.permission === 'view') {
    store.setReadOnly(true)
    return
  }
  if (!room.canSave || !store.getStorageBinding()) return
  store.state.autosaveEnabled = true
  void store.saveFigFile().catch(() => undefined)
}

/**
 * Leaves a tab whose person may no longer open its document read-only, and says so. What reached
 * the document is in it and is not saved again; what only the tab has goes to an unsaved tab.
 */
export async function leaveShutOut(store: EditorStore, documentId: string): Promise<void> {
  const name = store.state.documentName
  // While the copy is made as well, which takes seconds for a large document.
  store.setReadOnly(true)
  store.state.autosaveEnabled = false
  try {
    if (!(await keepWindowChanges(store, null, { documentId, name, access: 'ended' }))) {
      toast.warning(messageStores['cloud/editor'].get().accessEnded({ name }), undefined, {
        sticky: true
      })
    }
    store.markDocumentSaved()
    // A link's tab uploads nothing; what waits is of the person's own tab on the document.
    if (store.getStorageBinding()) {
      await keepFileLeftHere(store, documentId, 'ended')
      await dropCanvasUploads(documentId)
    }
  } finally {
    leaveRefusedRoom(store, { permission: 'view', canSave: false })
  }
}

/**
 * Takes a tab out of the room whose relay closed on it for good, with `code`. One it may no longer
 * be in for want of access edits and saves nothing from that moment; the server then says whether
 * the access ended, as `isTurnedAway` tells of its refusal, or only the room's hold on the tab.
 * While the server can't say, the relay's word stands, and the tab only shows what it has.
 */
export async function leaveClosedRoom(
  store: EditorStore,
  code: number,
  room: {
    documentId: string
    permission: 'edit' | 'view'
    canSave: boolean
    nextTicket: () => Promise<CollaborationTicket>
    isTurnedAway: (error: unknown) => boolean
  }
): Promise<void> {
  if (code !== RELAY_CLOSE.unauthorized) {
    leaveRefusedRoom(store, room)
    return
  }
  // First, since a tab saves what it shows as soon as its room no longer keeps it.
  store.state.autosaveEnabled = false
  const resume = pauseEdits(store)
  try {
    setRefused(store, true)
    // An edit the pause ended is counted in a microtask, and the room has to know of it.
    await Promise.resolve()
    leaveCloudRoom(store)
    // Whatever reached the room is in the document, stored or not; what was held for it did not.
    const { leftUnsent } = rememberShown(documentOf(store), room.documentId, {})
    const unsent = dropHeldEdits(store) || leftUnsent
    const access = await room.nextTicket().then(
      () => 'open' as const,
      (error: unknown) => (room.isTurnedAway(error) ? ('ended' as const) : ('unknown' as const))
    )
    // The tab closed, shows another document, or was told to join again.
    if (!cloudRoomsRefused.value.has(store) || !shownDocument(documentOf(store), room.documentId))
      return
    if (access === 'open') {
      leaveRefusedRoom(store, room)
      return
    }
    rememberShown(documentOf(store), room.documentId, { leftUnsaved: unsent, leftUnsent: unsent })
    if (access === 'ended') {
      await leaveShutOut(store, room.documentId)
      return
    }
    // Closing the tab asks only about what the room never got.
    if (unsent) store.markDocumentChanged()
    else store.markDocumentSaved()
    leaveRefusedRoom(store, { permission: 'view', canSave: false })
  } finally {
    resume()
  }
}

/**
 * Joins a refused tab's room again, showing the document as the server holds it. A rejoin that
 * fails, or ends without a room, leaves the tab refused, so it can try again.
 */
export async function rejoinRefusedRoom(store: EditorStore): Promise<void> {
  setRefused(store, false)
  try {
    await restartCloudRoom(store, { rereads: true })
  } finally {
    if (!roomForStore(store) && getTabForStore(store)) setRefused(store, true)
  }
}

/** Leaves the room's saving and status behind once its tab closes. */
export function stopWithTab(store: EditorStore, room: LiveRoom): void {
  liveRooms.get(store)?.stopWatching()
  const stopWatching = watch(allTabs, () => {
    if (roomForStore(store)) return
    if (liveRooms.get(store)?.room === room) {
      liveRooms.delete(store)
      room.stop()
    }
    stopWatching()
  })
  liveRooms.set(store, { room, stopWatching })
}

/** A tab's stored Cloud document while the tab is in no room, joins none, and was refused none. */
function roomlessDocument(store: EditorStore) {
  const binding = store.getStorageBinding()
  const settled = roomForStore(store) || starting.has(store) || cloudRoomsRefused.value.has(store)
  return binding && isCloudBinding(binding) && !settled ? binding : null
}

/** How a tab comes to its room. */
interface RoomEntry {
  /** A wait the caller began already, which joining ends. */
  begun?: RoomWait
  /** Whether the tab's room just ended, so the tab may show an older version until it is in one. */
  moving?: boolean
  /** Reads the document again whatever the ticket says. */
  rereads?: boolean
}

/** Opens the room `ticket` is for, as whoever is signed in to `target`'s server. */
function openTicketRoom(
  { store, binding, nextTicket, wait }: RoomApproach,
  { client, server }: NonNullable<ReturnType<typeof cloudShareTarget>>,
  ticket: CollaborationTicket,
  serverURL: string
): ReturnType<typeof openCloudDocumentRoom> {
  // One that fails tries again by itself, unless the document is no longer this account's to open.
  const restart = () =>
    void restartCloudRoom(store)
      .catch((error: unknown) =>
        isShutOut(error) ? leaveShutOut(store, binding.documentId) : undefined
      )
      .catch((error: unknown) => console.warn('[Cloud] Leaving the document failed:', error))
  const account = cloudConnection(server.id).account
  joinedAs.set(store, { serverId: server.id, accountId: account?.id ?? null })
  return openCloudDocumentRoom(store, {
    // The account as the connection knows it now, so a new name reaches the room.
    identity: account
      ? accountRoomIdentity(() => cloudConnection(server.id).account ?? account)
      : undefined,
    roomId: ticket.roomId,
    transport: cloudTicketRelayJoin(serverURL, ticket, nextTicket, {
      onRestored: restart,
      isTurnedAway: isShutOut,
      onRefused: (code) =>
        void leaveClosedRoom(store, code, {
          documentId: binding.documentId,
          permission: ticket.permission,
          canSave: true,
          nextTicket,
          isTurnedAway: isShutOut
        }).catch((error: unknown) => console.warn('[Cloud] Leaving the document failed:', error))
    }),
    permission: ticket.permission,
    readOnly: ticket.readOnly,
    images: cloudRoomImages({
      client,
      documentId: binding.documentId,
      canStore: ticket.permission === 'edit',
      objectFetch: storageFetch
    }),
    roomIsCurrent: async () => (await nextTicket()).roomId === ticket.roomId,
    onRestored: restart,
    wait
  })
}

/**
 * Joins a Cloud document's room on its server's relay, when the server runs one. Edits reach
 * everyone in the room as they happen; an empty room takes this tab's document once the relay
 * has answered; a viewer's tab is read-only. The tab's edits wait from before the ticket is asked
 * for until the room says what it holds, once for each document the tab shows: a later try to
 * join, as after a ticket that failed, leaves someone at work alone. While the server can't be
 * asked, edits go on and are held for the room. A tab whose document moved on to a newer version
 * reads that before it joins, and takes no edits meanwhile.
 */
export async function startCloudRoom(
  store: EditorStore,
  { begun, moving = false, rereads = false }: RoomEntry = {}
): Promise<void> {
  const binding = roomlessDocument(store)
  const target = binding && cloudShareTarget(binding)
  if (!binding || !target?.discovery.capabilities.collaboration) {
    begun?.endOutOfReach()
    // Held for the room while the server can't be asked, unless it is known to run none.
    if (binding) (target ? dropHeldEdits : beginHoldingEdits)(store)
    return
  }
  starting.add(store)
  beginHoldingEdits(store)
  let opened = false
  // A tab that closes while its document is on the way stops waiting for it.
  const closed = new AbortController()
  const stopWatching = watch(allTabs, () => {
    if (!getTabForStore(store)) closed.abort()
  })
  const nextTicket = () => target.client.getCollaborationTicket(binding.documentId)
  const approach: RoomApproach = {
    store,
    binding,
    nextTicket,
    current: () => store.getStorageBinding() === binding && getTabForStore(store) !== undefined,
    closed: closed.signal,
    rereads,
    wait: begun
  }
  try {
    // After a restore the room gets its time once the newer version is in, not before.
    if (!moving) approach.wait = await waitForTicket(store, binding.documentId, begun)
    const first = await ticketToJoin(approach)
    if (!first?.serverURL) {
      dropHeldEdits(store)
      return
    }
    approach.wait?.startClock()
    const room = openTicketRoom(approach, target, first, first.serverURL)
    opened = true
    stopWithTab(store, room)
    stopJoiningLater(store)
    // Not waited for: a restore at this moment has to find the tab in its room, not on its way.
    void rememberRoom(store, binding.documentId, first.roomEpoch, room.session).catch(
      (error: unknown) => console.warn('[Cloud] Recording the document’s room failed:', error)
    )
  } catch (error) {
    joinLater(store, { moving, rereads: approach.rereads }, error, (entry) =>
      startCloudRoom(store, entry)
    )
    throw error
  } finally {
    stopWatching()
    starting.delete(store)
    // Without a room the tab edits on its own, and a later join takes what it held till then.
    if (!opened) approach.wait?.end()
  }
}

/**
 * Gets the document of `store` onto its server as the tab shows it: through the room's saver
 * while the tab is in a room, or by uploading it itself. Whether it got there. The room hears that
 * the tab's own edits are saved from this tab, since the saver's word may come later.
 */
export async function uploadCloudDocument(store: EditorStore): Promise<boolean> {
  const live = liveRooms.get(store)
  if (!live) return uploadStoredDocument(store)
  const saves = roomForStore(store)?.saves
  const documentId = store.getStorageBinding()?.documentId
  const clients = documentId ? shownDocument(documentOf(store), documentId)?.clients : undefined
  const own = clients && saves?.counts(clients)
  const uploaded = await live.room.upload()
  if (uploaded && own) saves?.markSaved(own)
  return uploaded
}

const restarting = new WeakSet<EditorStore>()

/** Takes the tab out of its room, leaving the document it shows as it is. */
export function leaveCloudRoom(store: EditorStore): void {
  // While the room can still say which of the tab's edits are saved.
  leaveShownRoom(documentOf(store))
  // The relay goes on keeping what it has, which the tab would otherwise save again on its own.
  if (store.state.roomKeepsEdits) store.markDocumentSaved()
  const live = liveRooms.get(store)
  live?.stopWatching()
  live?.room.stop()
  liveRooms.delete(store)
  joinedAs.delete(store)
  const session = roomForStore(store)
  if (session) leaveRoom(session)
}

/**
 * Joins the room again as whoever is signed in now, after signing in as another account or out.
 * The relay knows a peer by the account on its ticket, so the old connection cannot carry on.
 */
async function rejoinCloudRoom(store: EditorStore): Promise<void> {
  if (restarting.has(store)) return
  // Before leaving, so what is being edited ends in the room it was begun in.
  const wait = awaitRoom(store)
  restarting.add(store)
  try {
    leaveCloudRoom(store)
    await startCloudRoom(store, { begun: wait })
  } finally {
    restarting.delete(store)
  }
}

/**
 * Sessions that ended for good, unlike a check in progress or a server out of reach for now; one
 * whose terms changed ends until they are accepted, and its rooms with it.
 */
const ENDED: ReadonlySet<CloudSessionState> = new Set([
  'signed-out',
  'expired',
  'closed',
  'two-step',
  'terms'
])

/**
 * Whether the tab's room was joined as someone the server no longer has signed in here: a session
 * that ended, which can keep its account, or another account or none, as signing out leaves. A
 * check in progress or an outage keeps the account, so it changes nothing.
 */
function accountChanged(store: EditorStore): boolean {
  const joined = joinedAs.get(store)
  if (!joined) return false
  const connection = cloudConnection(joined.serverId)
  if (ENDED.has(connection.state)) return true
  return (connection.account?.id ?? null) !== joined.accountId
}

/**
 * Moves a tab on after its room ended: to its document's new room, showing the version it was
 * restored to, or back into the same one with the access the tab has now. The old room's edits are
 * left behind with it, except the tab's own that no version holds, which go to a copy. `rereads`
 * shows the document as the server holds it in either case.
 */
export async function restartCloudRoom(
  store: EditorStore,
  { rereads = false }: Pick<RoomEntry, 'rereads'> = {}
): Promise<void> {
  const binding = store.getStorageBinding()
  if (!binding || restarting.has(store)) return
  const begun = awaitRoom(store)
  const viewing = cloudRoomPermissions.value.get(store) === 'view'
  restarting.add(store)
  try {
    leaveCloudRoom(store)
    // Until the new room says otherwise, whoever may only view still may only view.
    if (viewing) store.setReadOnly(true)
    const known = shownDocument(documentOf(store), binding.documentId) !== null
    await startCloudRoom(store, { begun, moving: true, rereads: rereads || !known })
  } finally {
    restarting.delete(store)
  }
}

/** Starts the room of every open Cloud document, as tabs open and documents move to Cloud. */
export function watchCloudRooms(): () => void {
  return watch(
    () => {
      // Tabs, their bindings, and sign-ins are reactive; the snapshot carries the stores.
      void allTabs.value
      void cloudConnections.value
      return getTabsSnapshot().map((tab) => [tab.store, tab.store.getStorageBinding()] as const)
    },
    (entries) => {
      for (const [store] of entries) {
        const joining = accountChanged(store) ? rejoinCloudRoom(store) : startCloudRoom(store)
        void joining.catch(() => undefined)
      }
    },
    { immediate: true }
  )
}
