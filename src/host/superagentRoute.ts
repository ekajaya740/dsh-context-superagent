import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config'
import type { ConnectionHostFace } from './connection'
import { REMOTE_PROXY_HEADER, fetchFleet, remoteProfileOf } from './remoteProfile'

export const SUPERAGENT_FLEET_ROUTE = '/api/dsh-context-superagent/fleet'

/** Serves the live Superagent fleet from the configured remote profile, or this profile when unset. */
export function watchSuperagentFleetRoute(ctx: Context, config: Config): void {
  ctx.inject(['connection'], c => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    const registry = connection?.fetch
    if (registry === undefined || typeof registry.register !== 'function') return
    const register = registry.register.bind(registry)
    const fetch = (request: Request): Promise<Response> => {
      const remote = request.headers.get(REMOTE_PROXY_HEADER) === '1' ? null : remoteProfileOf(config)
      return fetchFleet(remote, request)
    }
    c.effect(() => register({ path: SUPERAGENT_FLEET_ROUTE, methods: ['GET'], requestBody: 'buffered', fetch }), 'dsh-context: superagent fleet route')
  })
}
