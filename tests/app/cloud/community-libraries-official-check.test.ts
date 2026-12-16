import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'

import { fetchStub } from '@open-pencil/test-support/fetch'

import { communityLibraryCatalog } from '@/app/cloud/libraries'

afterEach(() => {
  mock.restore()
})

describe('the community libraries, in a build with the official check off', () => {
  test('have no catalog, so nothing asks the official server for them', () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
      fetchStub(async () => Response.error())
    )

    expect(communityLibraryCatalog(false)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('have the official gallery’s catalog with the check on', () => {
    expect(communityLibraryCatalog(true)).not.toBeNull()
  })
})
