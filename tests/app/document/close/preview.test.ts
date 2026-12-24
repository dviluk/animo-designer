import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, spyOn, test } from 'bun:test'

import {
  commitDOMCodeSession,
  createDOMCodeSession,
  previewDOMCode,
  resetDOMCodePreview
} from '@/app/code/dom-preview'
import { pageAsksBeforeLeaving } from '@/app/document/close/exit'
import { answerClosePrompt, closePrompt } from '@/app/document/close/prompt'
import { allTabs, closeTab, createTab, getTabById, type Tab } from '@/app/tabs'
import { reusableTabStore } from '@/app/tabs/open/show'

import { request, useAutomationHandlerGlobals } from '#tests/helpers/automation/handlers'
import { stubHTMLImporter } from '#tests/helpers/code-preview'

useAutomationHandlerGlobals()

let tab: Tab

// Checks compare ids and names, never a tab or a store: a check that fails would print it whole,
// with everything its editor holds, and fill the memory.
const isOpen = () => getTabById(tab.id) !== undefined
const pageName = () => tab.store.graph.getPages()[0].name
const marked = () => allTabs.value.find(({ id }) => id === tab.id)?.isDirty

async function preview() {
  const session = createDOMCodeSession(tab.store)
  expect(await previewDOMCode(tab.store, session, '<p>Written</p>', 'css')).toEqual({ ok: true })
  return session
}

/** Closes the tab, answering what it asks; whether it asked. */
async function close(answer: 'save' | 'discard' | 'cancel'): Promise<boolean> {
  const closing = closeTab(tab.id)
  await new Promise((resolve) => {
    setTimeout(resolve, 5)
  })
  const asked = closePrompt.value !== null
  if (asked) answerClosePrompt(answer)
  await closing
  return asked
}

/** What the document held as it was saved. */
function savedPages(): string[] {
  const saved: string[] = []
  spyOn(tab.store, 'saveFigFile').mockImplementation(async () => {
    saved.push(pageName())
    tab.store.markDocumentSaved()
    return true
  })
  return saved
}

beforeEach(async () => {
  stubHTMLImporter()
  // Those an earlier case stayed on, which would go on asking.
  for (const { id } of allTabs.value) await closeTab(id, 'discard')
  tab = createTab()
  tab.store.markDocumentSaved()
})

describe('closing a saved document while it shows a preview of typed code', () => {
  test('asks, and saves the preview as part of it', async () => {
    await preview()
    const saved = savedPages()
    expect(await close('save')).toBe(true)
    expect(saved).toEqual(['Code preview'])
    expect(isOpen()).toBe(false)
  })

  test('asks, and closes without it', async () => {
    await preview()
    const saved = savedPages()
    expect(await close('discard')).toBe(true)
    expect(saved).toEqual([])
    expect(isOpen()).toBe(false)
  })

  test('goes on showing it when the person stays', async () => {
    await preview()
    expect(await close('cancel')).toBe(true)
    expect(isOpen()).toBe(true)
    expect(pageName()).toBe('Code preview')
  })

  test('asks where a room keeps the document too', async () => {
    tab.store.updateNodeWithUndo(tab.store.state.currentPageId, { name: 'Drawn' })
    tab.store.state.roomKeepsEdits = true
    await preview()
    expect(await close('cancel')).toBe(true)
    expect(isOpen()).toBe(true)
  })

  test('saves nothing before the person answers where nothing else changed', async () => {
    tab.store.state.roomKeepsEdits = true
    await preview()
    const saved = savedPages()
    expect(await close('cancel')).toBe(true)
    expect(saved).toEqual([])
  })

  test('tells an app that closes it for the person', async () => {
    const { graph } = tab.store
    const session = await preview()
    const saved = savedPages()
    const byApp = (unsaved: 'error' | 'save') =>
      request('close_document', { document_id: tab.id, unsaved })
    await expect(byApp('error')).rejects.toThrow('has unsaved changes')
    // With nowhere to save it, the design is left as it was, and its preview in view.
    await expect(byApp('save')).rejects.toThrow('has not been saved to a file yet')
    expect(tab.store.graph === session.previewGraph).toBe(true)
    expect(graph.getPages()[0].name).not.toBe('Code preview')

    spyOn(tab.store, 'hasWritableSource').mockReturnValue(true)
    await byApp('save')
    expect(saved[0]).toBe('Code preview')
    expect(isOpen()).toBe(false)
  })
})

test('a tab is marked, and leaving the page asks, for as long as a preview is shown', async () => {
  expect([marked(), pageAsksBeforeLeaving()]).toEqual([false, false])
  const reset = await preview()
  expect([marked(), pageAsksBeforeLeaving()]).toEqual([true, true])
  resetDOMCodePreview(tab.store, reset)
  expect([marked(), pageAsksBeforeLeaving()]).toEqual([false, false])
  commitDOMCodeSession(tab.store, await preview())
  expect([marked(), pageAsksBeforeLeaving()]).toEqual([true, true])
})

test('a file opens beside an empty design that shows a preview, not in its place', async () => {
  /** Whether a file would open in the design's own tab. */
  const takesItsPlace = () => reusableTabStore().store === tab.store
  const session = await preview()
  expect(takesItsPlace()).toBe(false)
  await closeTab(allTabs.value.at(-1)?.id ?? '', 'discard')
  resetDOMCodePreview(tab.store, session)
  expect(takesItsPlace()).toBe(true)
})
