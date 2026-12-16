import type { CloudServerConfig } from '#cloud/server'
import type { CloudErrorReporter } from '#cloud/server/errors'
import type { PostHogOptions } from 'posthog-node'

/** Which runtime serves the deployment, as its error reports name it. */
export type CloudRuntimeName = 'node' | 'cloudflare'

/**
 * No reporter: this server sends its errors to no one, whatever `[error_tracking]` names, and says
 * so once when the deployment names one. Upstream reports them to that PostHog project; its
 * errors still reach the server's own log.
 */
export function createCloudErrorReporter(
  config: CloudServerConfig,
  _runtime: CloudRuntimeName,
  _options: Pick<PostHogOptions, 'fetch'> = {}
): CloudErrorReporter | undefined {
  if (config.errorTracking) {
    console.warn('[Cloud] [error_tracking] is ignored: this server sends no error reports')
  }
  return undefined
}
