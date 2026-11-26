import { describe, expect, test } from 'bun:test'

import { FontManager } from '@open-pencil/core/text'

/**
 * A build with online fonts off passes no provider to `setOnlineFontProviders`
 * (src/app/editor/fonts/index.ts), and from then on the editor may reach no font provider. An HTML
 * import asks `servesFontFile` for each source an `@font-face` rule lists until one loads, so that
 * check must answer without one.
 */
describe('online fonts off', () => {
  test('a page font file is checked without a request to any provider', async () => {
    const requests: string[] = []
    const fonts = new FontManager()
    fonts.setWebFontFetch(async (input) => {
      requests.push(String(input))
      return new Response(null, { status: 404 })
    })
    fonts.setOnlineFontProviders({})

    expect(
      await fonts.servesFontFile(
        'Inter',
        'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-400-normal.woff2'
      )
    ).toBe(false)
    expect(
      await fonts.servesFontFile('Roboto', 'https://fonts.gstatic.com/s/roboto/v1/latin.woff2')
    ).toBe(false)
    expect(requests).toEqual([])
  })
})
