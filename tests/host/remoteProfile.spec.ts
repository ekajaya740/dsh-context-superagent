import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, test, vi } from 'vitest'
import { mountPostRoute, setPostRouteProxy } from '../../src/host/postRoute'
import { REMOTE_PROXY_HEADER, clearRemoteProfileCache, fetchFleet, fetchRemoteProfile, proxyRemoteRoute, remoteProfileOf, routeProxyOf, type RemoteProfile } from '../../src/host/remoteProfile'
import { SUPERAGENT_FLEET_ROUTE, watchSuperagentFleetRoute } from '../../src/host/superagentRoute'
import { until } from './helpers/backfill'

const REMOTE: RemoteProfile = { url: 'http://remote.test:3999', token: 'remote-token' }

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function loginResponse(cookie = 'dsh-auth=remote; Path=/; HttpOnly'): Response {
  return new Response(null, { status: 303, headers: { 'set-cookie': cookie } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  clearRemoteProfileCache()
})

describe('remoteProfileOf', () => {
  test('stays local when the URL is blank or the config is not an object', () => {
    assert.equal(remoteProfileOf(undefined), null)
    assert.equal(remoteProfileOf({}), null)
    assert.equal(remoteProfileOf({ superagentProfileUrl: '   ' }), null)
  })

  test('normalizes the URL, reads live getter values, and accepts an embedded token', () => {
    assert.deepEqual(remoteProfileOf({ superagentProfileUrl: 'http://127.0.0.1:3082/', superagentProfileToken: ' tok ' }), { url: 'http://127.0.0.1:3082', token: 'tok' })
    assert.deepEqual(remoteProfileOf({ superagentProfileUrl: { get: () => 'http://127.0.0.1:3082/?token=embedded' } }), { url: 'http://127.0.0.1:3082', token: 'embedded' })
    assert.deepEqual(remoteProfileOf({ superagentProfileUrl: { get: () => 'http://127.0.0.1:3082/?token=embedded' }, superagentProfileToken: { get: () => 'explicit' } }), {
      url: 'http://127.0.0.1:3082',
      token: 'explicit',
    })
  })

  test('keeps the raw URL when parsing fails and ignores a throwing live getter', () => {
    assert.deepEqual(remoteProfileOf({ superagentProfileUrl: 'not a url' }), { url: 'not a url', token: '' })
    assert.deepEqual(
      remoteProfileOf({
        superagentProfileUrl: 'http://127.0.0.1:3082',
        superagentProfileToken: {
          get: () => {
            throw new Error('hostile')
          },
        },
      }),
      { url: 'http://127.0.0.1:3082', token: '' },
    )
  })
})

describe('remote profile proxying', () => {
  test('exchanges the web token for a cookie and forwards a dsh-context POST to the remote profile', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = urlOf(input)
        calls.push({ url, init })
        if (url === 'http://remote.test:3999/?token=remote-token') return loginResponse()
        if (url === 'http://remote.test:3999/api/dsh-context/fleet') return Response.json({ ok: true, value: { remote: true } }, { headers: { 'set-cookie': 'leak=no' } })
        throw new Error(`unexpected ${url}`)
      }),
    )
    const response = await proxyRemoteRoute(
      new Request('http://local.test/api/dsh-context/fleet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sessionId":"s1"}' }),
      REMOTE,
    )
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, value: { remote: true } })
    assert.equal(response.headers.get('set-cookie'), null, 'set-cookie is not relayed to the local browser')
    assert.deepEqual(
      calls.map(call => call.url),
      ['http://remote.test:3999/?token=remote-token', 'http://remote.test:3999/api/dsh-context/fleet'],
    )
    const headers = new Headers(calls[1]?.init.headers)
    assert.equal(headers.get('cookie'), 'dsh-auth=remote')
    assert.equal(headers.get('origin'), 'http://remote.test:3999')
    assert.equal(headers.get(REMOTE_PROXY_HEADER), '1')
    assert.equal(new TextDecoder().decode(calls[1]?.init.body as ArrayBuffer), '{"sessionId":"s1"}')
  })

  test('retries once with a fresh login when the remote rejects the cached cookie', async () => {
    let logins = 0
    let apiCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = urlOf(input)
        if (url === 'http://remote.test:3999/?token=remote-token') {
          logins++
          return loginResponse(`dsh-auth=login-${logins}; Path=/`)
        }
        apiCalls++
        const cookie = new Headers(init.headers).get('cookie')
        if (apiCalls === 1) return new Response('unauthorized', { status: 401 })
        assert.equal(cookie, 'dsh-auth=login-2')
        return Response.json({ ok: true, value: 'ok' })
      }),
    )
    const first = await fetchRemoteProfile(REMOTE, '/api/dsh-context/version', { method: 'POST', body: '{}' })
    assert.equal(first.status, 200)
    assert.equal(logins, 2)
    assert.equal(apiCalls, 2)
    const second = await fetchRemoteProfile(REMOTE, '/api/dsh-context/version', { method: 'POST', body: '{}' })
    assert.equal(second.status, 200)
    assert.equal(logins, 2, 'the refreshed cookie is reused')
    assert.equal(apiCalls, 3)
  })

  test('reports a remote failure as a 502 envelope instead of falling through', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    )
    const response = await proxyRemoteRoute(new Request('http://local.test/api/dsh-context/fleet', { method: 'POST', body: '{}' }), REMOTE)
    assert.equal(response.status, 502)
    const body = (await response.json()) as { ok: boolean; error: { code: string } }
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'dsh-context/remote-profile')
  })

  test('handles relative route URLs and rejects unaddressable ones', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = urlOf(input)
        calls.push(url)
        if (url === 'http://remote.test:3999/?token=remote-token') return loginResponse()
        return Response.json({ ok: true })
      }),
    )
    const relative = { url: '/api/dsh-context/version?x=1', method: 'POST', headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) } as Request
    const ok = await proxyRemoteRoute(relative, REMOTE)
    assert.equal(ok.status, 200)
    assert.equal(calls[1], 'http://remote.test:3999/api/dsh-context/version?x=1')
    const unaddressable = { url: 'relative', method: 'POST', headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) } as Request
    const failed = await proxyRemoteRoute(unaddressable, REMOTE)
    assert.equal(failed.status, 502)
  })

  test('reads a legacy single set-cookie header and tolerates its absence', async () => {
    const sent: (string | null)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = urlOf(input)
        if (url === 'http://remote.test:3999/?token=remote-token') {
          return { headers: { get: (name: string) => (name === 'set-cookie' ? 'dsh-auth=legacy; Path=/' : null) } } as unknown as Response
        }
        sent.push(new Headers(init.headers).get('cookie'))
        return Response.json({ ok: true })
      }),
    )
    const ok = await fetchRemoteProfile(REMOTE, '/api/dsh-context/version', { method: 'POST', body: '{}' })
    assert.equal(ok.status, 200)
    assert.equal(sent[0], 'dsh-auth=legacy')

    clearRemoteProfileCache()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = urlOf(input)
        if (url === 'http://remote.test:3999/?token=remote-token') {
          return { headers: { get: () => null } } as unknown as Response
        }
        sent.push(new Headers(init.headers).get('cookie'))
        return Response.json({ ok: true })
      }),
    )
    const missing = await fetchRemoteProfile(REMOTE, '/api/dsh-context/version', { method: 'POST', body: '{}' })
    assert.equal(missing.status, 200)
    assert.equal(sent[1], null)
  })
})

describe('Superagent fleet bridge', () => {
  test('fetchFleet reads the local origin and forwards the browser cookie when no remote profile is configured', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        calls.push({ url: urlOf(input), init })
        return Response.json({ agents: [], counts: { agents: 0, running: 0 } })
      }),
    )
    const response = await fetchFleet(null, new Request('http://127.0.0.1:3082/api/dsh-context-superagent/fleet', { headers: { cookie: 'dsh-auth=local' } }))
    assert.equal(response.status, 200)
    assert.equal(calls[0]?.url, 'http://127.0.0.1:3082/orchestrator/api/fleet')
    const headers = new Headers(calls[0]?.init.headers)
    assert.equal(headers.get('x-orchestrator-request'), '1')
    assert.equal(headers.get('cookie'), 'dsh-auth=local')
  })

  test('fetchFleet reads the remote Superagent fleet with the remote profile login cookie', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = urlOf(input)
        calls.push({ url, init })
        if (url === 'http://remote.test:3999/?token=remote-token') return loginResponse()
        if (url === 'http://remote.test:3999/orchestrator/api/fleet') {
          return Response.json({
            agents: [
              { id: 'main', role: 'router' },
              { id: 'child', role: 'subagent', parentId: 'main' },
            ],
          })
        }
        throw new Error(`unexpected ${url}`)
      }),
    )
    const response = await fetchFleet(REMOTE, new Request('http://127.0.0.1:3082/api/dsh-context-superagent/fleet'))
    assert.equal(response.status, 200)
    const body = (await response.json()) as { agents: unknown[] }
    assert.equal(body.agents.length, 2)
    assert.equal(calls[1]?.url, 'http://remote.test:3999/orchestrator/api/fleet')
    const headers = new Headers(calls[1]?.init.headers)
    assert.equal(headers.get('cookie'), 'dsh-auth=remote')
    assert.equal(headers.get(REMOTE_PROXY_HEADER), '1')
  })

  test('routeProxyOf follows the live config and returns null when no remote profile is configured', async () => {
    let url = ''
    const config = { superagentProfileUrl: { get: () => url } }
    const proxy = routeProxyOf(config)
    assert.equal(proxy.active(), false)
    assert.equal(await proxy.handle(new Request('http://local.test/api/dsh-context/version', { method: 'POST', body: '{}' })), null)

    url = 'http://remote.test:3999'
    assert.equal(proxy.active(), true)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const target = urlOf(input)
        if (target === 'http://remote.test:3999/?token=') return loginResponse()
        return Response.json({ ok: true, value: 'remote' })
      }),
    )
    const response = await proxy.handle(new Request('http://local.test/api/dsh-context/version', { method: 'POST', body: '{}' }))
    assert.equal(response?.status, 200)
    assert.deepEqual(await response?.json(), { ok: true, value: 'remote' })
  })

  test('fetchFleet prefers the incoming Host header over a synthetic route request origin', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        calls.push(urlOf(input))
        return Response.json({ agents: [], counts: { agents: 0, running: 0 } })
      }),
    )
    const response = await fetchFleet(null, new Request('http://localhost/api/dsh-context-superagent/fleet', { headers: { host: '127.0.0.1:3082', cookie: 'dsh-auth=local' } }))
    assert.equal(response.status, 200)
    assert.equal(calls[0], 'http://127.0.0.1:3082/orchestrator/api/fleet')
  })

  test('fetchFleet returns a 502 on network failure and falls back to the Host header for relative requests', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    )
    const failed = await fetchFleet(null, new Request('http://127.0.0.1:3082/api/dsh-context-superagent/fleet'))
    assert.equal(failed.status, 502)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ agents: [] })),
    )
    const relative = { url: 'relative', method: 'GET', headers: new Headers({ host: '127.0.0.1:3082' }) } as Request
    const fallback = await fetchFleet(null, relative)
    assert.equal(fallback.status, 200)
    assert.equal(vi.mocked(globalThis.fetch).mock.calls[0]?.[0], 'http://127.0.0.1:3082/orchestrator/api/fleet')

    const noHost = { url: 'relative', method: 'GET', headers: new Headers() } as Request
    const missing = await fetchFleet(null, noHost)
    assert.equal(missing.status, 502)
  })

  test('watchSuperagentFleetRoute registers a GET route that proxies the configured remote profile', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = urlOf(input)
        if (url === 'http://remote.test:3999/?token=remote-token') return loginResponse()
        if (url === 'http://remote.test:3999/orchestrator/api/fleet') return Response.json({ agents: [{ id: 'main', role: 'router' }] })
        throw new Error(`unexpected ${url}`)
      }),
    )
    const ctx = new Context()
    const routes = new Map<string, { fetch?: (request: Request) => Promise<Response>; methods?: readonly string[] }>()
    ctx.provide('connection', {
      fetch: {
        register: (route: { path: string; fetch: (request: Request) => Promise<Response>; methods?: readonly string[] }) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    })
    watchSuperagentFleetRoute(ctx, { superagentProfileUrl: 'http://remote.test:3999', superagentProfileToken: 'remote-token' })
    const route = await until(() => routes.get(SUPERAGENT_FLEET_ROUTE), 'the fleet route mounted')
    assert.ok(route?.fetch, 'the fleet route has a fetch handler')
    assert.deepEqual(route.methods, ['GET'])
    const response = await route.fetch(new Request('http://127.0.0.1:3082/api/dsh-context-superagent/fleet'))
    assert.deepEqual(await response.json(), { agents: [{ id: 'main', role: 'router' }] })
  })

  test('mountPostRoute proxies local routes when a proxy is installed and leaves local handling on bypass', async () => {
    const ctx = new Context()
    const routes = new Map<string, { fetch?: (request: Request) => Promise<Response> }>()
    ctx.provide('connection', {
      fetch: {
        register: (route: { path: string; fetch: (request: Request) => Promise<Response> }) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    })
    setPostRouteProxy({
      active: () => true,
      handle: async request => {
        if (request.headers.get(REMOTE_PROXY_HEADER) === '1') return null
        return Response.json({ proxied: true })
      },
    })
    mountPostRoute({ ctx, deps: ['connection'], path: '/api/dsh-context/proxy-test', label: 'proxy test', handler: () => () => Response.json({ local: true }) })
    const route = await until(() => routes.get('/api/dsh-context/proxy-test'), 'the proxy test route mounted')
    assert.ok(route?.fetch)
    const proxied = await route.fetch(new Request('http://local.test/api/dsh-context/proxy-test', { method: 'POST', body: '{}' }))
    assert.deepEqual(await proxied.json(), { proxied: true })
    const local = await route.fetch(new Request('http://local.test/api/dsh-context/proxy-test', { method: 'POST', headers: { [REMOTE_PROXY_HEADER]: '1' }, body: '{}' }))
    assert.deepEqual(await local.json(), { local: true })
    setPostRouteProxy(undefined)
  })
})
