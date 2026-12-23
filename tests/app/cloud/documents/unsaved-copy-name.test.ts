import { describe, expect, test } from 'bun:test'

import { CLOUD_DOCUMENT_NAME_MAX_LENGTH } from '@open-pencil/cloud/contract'

import { unsavedCopyName } from '@/app/cloud/documents/unsaved-copy-name'

const describeCopy = ({ name, time }: { name: string; time: string }) => `${name}, kept ${time}`
/** Five past two in the afternoon of Dec 22, where the test runs. */
const CHANGED = new Date(2026, 11, 22, 14, 5)
const named = (name: string) => unsavedCopyName(name, CHANGED, describeCopy)

describe('the name of a copy of unsaved changes', () => {
  test('keeps the shape of a dated name, with its own day and nobody’s approval', () => {
    expect(named('2026-12-13 · Tasks · Day view: badges · approved')).toBe(
      '2026-12-22 · Tasks · Day view: badges, kept 14:05 · draft'
    )
  })

  test('keeps every part between the date and the state', () => {
    expect(named('2026-12-13 · Tasks · Day · Badges · approved')).toBe(
      '2026-12-22 · Tasks · Day · Badges, kept 14:05 · draft'
    )
  })

  test('says the day too for any other name', () => {
    expect(named('Homepage')).toBe('Homepage, kept 2026-12-22 14:05')
    expect(named('Draft · Tasks · Day · approved')).toBe(
      'Draft · Tasks · Day · approved, kept 2026-12-22 14:05'
    )
  })

  test.each([
    'L'.repeat(400),
    '😀'.repeat(200),
    `2026-12-13 · Tasks · ${'L'.repeat(400)} · approved`
  ])('fits what a server takes, with room for a number (%#)', (name) => {
    const copy = named(name)
    expect(`${copy} (12)`.length).toBeLessThanOrEqual(CLOUD_DOCUMENT_NAME_MAX_LENGTH)
    expect(copy).toContain(', kept ')
    // Half a character left at the cut can't be encoded.
    expect(() => encodeURIComponent(copy)).not.toThrow()
  })
})
