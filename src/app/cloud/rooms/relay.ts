import { onScopeDispose } from 'vue'

import { RELAY_SERVER_PEER } from '@open-pencil/collab'

import type { RoomSession } from '@/app/collab/session'
import type { EditorStore } from '@/app/editor/session'

/**
 * Says the room keeps the tab's edits while the relay is in it: the relay logs each edit it
 * forwards, so the tab saves only checkpoints and closes without asking. It is in once it answers
 * the tab's state, which it does on every connection, and out once it leaves.
 */
export function followRelay(store: EditorStore, session: RoomSession) {
  const relayOnly = (handler: () => void) => (peerId: string) => {
    if (peerId === RELAY_SERVER_PEER) handler()
  }
  onScopeDispose(
    session.onSynced(
      relayOnly(() => {
        store.state.roomKeepsEdits = true
      })
    )
  )
  onScopeDispose(
    session.onPeerLeave(
      relayOnly(() => {
        store.state.roomKeepsEdits = false
      })
    )
  )
  onScopeDispose(() => {
    store.state.roomKeepsEdits = false
  })
}
