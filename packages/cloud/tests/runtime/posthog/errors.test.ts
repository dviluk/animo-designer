import { describe, expect, spyOn, test } from 'bun:test'

import { createCloudErrorReporter } from '#cloud/runtime/posthog/errors'
import { parseCloudServerConfig } from '#cloud/server'

type ErrorTracking = { provider: 'posthog'; host: string; projectAPIKey: string }

function config(errorTracking?: ErrorTracking) {
  return parseCloudServerConfig({
    deployment: 'self-hosted',
    publicURL: 'https://cloud.example.com',
    databaseURL: 'postgresql://user:password@database/openpencil',
    authSecret: 'auth-secret-at-least-32-characters-long',
    s3Endpoint: 'https://objects.example.com',
    s3Region: 'us-east-1',
    s3Bucket: 'openpencil',
    s3AccessKeyId: 'access-key',
    s3SecretAccessKey: 'secret-key',
    errorTracking
  })
}

describe('PostHog error reporter', () => {
  test('is not created without error tracking', () => {
    expect(createCloudErrorReporter(config(), 'node')).toBeUndefined()
  })

  test('is not created with error tracking either, sends nothing, and says it ignores the section', () => {
    const sent: string[] = []
    const warned = spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const report = createCloudErrorReporter(
        config({
          provider: 'posthog',
          host: 'https://eu.i.posthog.com',
          projectAPIKey: 'phc_test'
        }),
        'node',
        {
          fetch: async (url) => {
            sent.push(url)
            return { status: 200, text: async () => '{}', json: async () => ({}) }
          }
        }
      )
      expect(report).toBeUndefined()
      expect(sent).toEqual([])
      expect(warned.mock.calls.map(([message]) => message)).toEqual([
        '[Cloud] [error_tracking] is ignored: this server sends no error reports'
      ])
    } finally {
      warned.mockRestore()
    }
  })
})
