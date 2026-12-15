import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { repoPath } from '@open-pencil/test-support/paths'

/**
 * This server runs no billing service, the one site upstream names its origin to, so its pages name
 * nothing to other sites. The portal's meta tag overrides the site server's header for the portal,
 * so it has to say so too.
 */
describe('pages name no referrer', () => {
  test('the portal page asks for no referrer', () => {
    const html = readFileSync(repoPath('pages/cloud.html'), 'utf8')
    expect(html.match(/<meta name="referrer" content="([^"]*)"/)?.[1]).toBe('no-referrer')
  })
})
