import { fromDate, getLocalTimeZone, toCalendarDate, toTime } from '@internationalized/date'

import { CLOUD_DOCUMENT_NAME_MAX_LENGTH } from '@open-pencil/cloud/contract'

const SEPARATOR = ' · '
const DATED = /^\d{4}-\d{2}-\d{2}$/
/** Room for the number a name that is taken gets. */
const NUMBER_LENGTH = 8

/** `text` cut to `length`, never through a character. */
function cut(text: string, length: number): string {
  return text.length <= length
    ? text
    : text
        .slice(0, Math.max(0, length))
        .replace(/[\uD800-\uDBFF]$/, '')
        .trimEnd()
}

/**
 * The name of the copy that keeps a window's changes when its design moved on to a newer version.
 * A name of dated parts, `2026-12-13 · Module · View: change · approved`, keeps its shape: the
 * copy's own date, what it holds and when it was changed after the view, and `draft`, since nobody
 * approved it. Any other name gets the day as well. `describe` puts the two together in the app's
 * language.
 */
export function unsavedCopyName(
  name: string,
  changedAt: Date,
  describe: (input: { name: string; time: string }) => string
): string {
  const changed = fromDate(changedAt, getLocalTimeZone())
  const day = toCalendarDate(changed).toString()
  const time = toTime(changed).toString().slice(0, 5)
  const parts = name.trim().split(SEPARATOR)
  const [date = '', ...rest] = parts
  const dated = parts.length >= 4 && DATED.test(date)
  const lead = dated ? [day, ...rest.slice(0, -2), ''].join(SEPARATOR) : ''
  const what = dated ? (rest.at(-2) ?? '') : name.trim()
  const tail = dated ? `${SEPARATOR}draft` : ''
  const when = dated ? time : `${day} ${time}`
  const fixed = `${lead}${describe({ name: '', time: when })}${tail}`.length + NUMBER_LENGTH
  const kept = cut(what, CLOUD_DOCUMENT_NAME_MAX_LENGTH - fixed)
  return `${lead}${describe({ name: kept, time: when })}${tail}`
}
