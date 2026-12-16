import { expect, test } from 'bun:test'

import { REPORTS_ENABLED } from '@/app/reports/state'
import { FEEDBACK_ENABLED } from '@/app/telemetry/config'

/**
 * The fork's builds send no ping, usage stats or problem report to upstream's feedback service,
 * whatever `VITE_OPENPENCIL_FEEDBACK` says; a merge that brings upstream's switch back fails here.
 */
test('the editor sends nothing to the feedback service, and offers no problem report', () => {
  expect(FEEDBACK_ENABLED).toBe(false)
  expect(REPORTS_ENABLED).toBe(false)
})
