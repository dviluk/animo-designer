import type { SceneGraph } from '@open-pencil/scene-graph'

import { keepStandIn, showsStandIn } from '@/app/editor/stand-in'

export type CloseChoice = 'save' | 'discard' | 'cancel'
export type CloseResult = 'saved' | 'discard' | 'cancel'

export interface ClosableDocument {
  readonly graph: SceneGraph
  state: { roomKeepsEdits: boolean }
  hasUnsavedChanges(): boolean
  saveFigFile(): Promise<boolean>
}

/**
 * Whether closing the document would lose edits: none are lost that its room keeps. A preview of
 * typed HTML/CSS is nowhere but in its tab, so it is lost.
 */
export function holdsUnkeptEdits(document: ClosableDocument): boolean {
  if (showsStandIn(document)) return true
  return document.hasUnsavedChanges() && !document.state.roomKeepsEdits
}

export async function confirmDocumentClose(
  document: ClosableDocument,
  choose: () => Promise<CloseChoice>
): Promise<CloseResult> {
  if (!document.hasUnsavedChanges() && !showsStandIn(document)) return 'saved'
  if (document.state.roomKeepsEdits && document.hasUnsavedChanges()) {
    // The room keeps the edits whatever this save does; it only brings the stored file up to date.
    await document.saveFigFile().catch(() => false)
    // Unless the room lost them meanwhile, when the person decides as for any other document.
    if (!holdsUnkeptEdits(document)) return 'saved'
  }
  const choice = await choose()
  if (choice !== 'save') return choice
  keepStandIn(document)
  const saved = await document.saveFigFile()
  // A preview kept just now reaches its room as this save runs, which counts it as an edit since.
  return saved && !holdsUnkeptEdits(document) ? 'saved' : 'cancel'
}
