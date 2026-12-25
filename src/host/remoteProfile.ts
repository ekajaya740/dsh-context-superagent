/** Host-side connection to a DSH Web profile that hosts Superagent. */
import type { RouteProxy } from './postRoute'

export interface RemoteProfile {
  /** Base URL of the remote DSH Web server, without a trailing slash. */
  url: string
  /** One DSH Web login token from that profile's `dsh web:` line. */
  token: string
}

export const REMOTE_PROXY_HEADER = 'x-dsh-context-remote-proxy'

interface LiveString {
  get?: () => unknown
}

function readString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return ''
  const get = (value as LiveString).get
  if (typeof get !== 'function') return ''
  try {
    const read = get.call(value)
    return typeof read === 'string' ? read : ''
  } catch {
    return ''
  }
}

/** Reads the configured remote profile, or null when this profile serves its own data. */
export function remoteProfileOf(config: unknown): RemoteProfile | null {
  if (config === null || typeof config !== 'object') return null
  const record = config as Record<string, unknown>
  const rawUrl = readString(record.superagentProfileUrl).trim()
  if (rawUrl === '') return null
  let token = readString(record.superagentProfileToken).trim()
  let url = rawUrl
  try {
    const parsed = new URL(rawUrl)
    const embedded = parsed.searchParams.get('token')
    if (embedded !== null && embedded !== '' && token === '') token = embedded
    parsed.search = ''
    parsed.hash = ''
    url = parsed.toString()
  } catch {
    // Keep the raw value so fetchRemote reports a useful connection error.
  }
  return { url: url.replace(/\/+$/, ''), token }
}

export function baseUrlOf(remote: RemoteProfile): string {
  const parsed = new URL(remote.url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('remote profile URL must use http or https')
  return parsed.toString().replace(/\/+$/, '')
}

function setCookiesOf(headers: Headers): string[] {
  const extra = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof extra.getSetCookie === 'function') return extra.getSetCookie()
  const raw = headers.get('set-cookie')
  return raw === null || raw === '' ? [] : [raw]
}

const cookieCache = new Map<string, Promise<string | null>>()

async function loginCookie(remote: RemoteProfile): Promise<string | null> {
  const base = baseUrlOf(remote)
  const response = await fetch(`${base}/?token=${encodeURIComponent(remote.token)}`, { method: 'GET', redirect: 'manual' })
  const pairs = setCookiesOf(response.headers)
    .map(value => value.split(';', 1)[0]?.trim() ?? '')
    .filter(value => value !== '')
  return pairs.length > 0 ? pairs.join('; ') : null
}

async function cookieFor(remote: RemoteProfile, refresh: boolean): Promise<string | null> {
  if (remote.token === '') return null
  const key = `${remote.url}\n${remote.token}`
  if (refresh) cookieCache.delete(key)
  let pending = cookieCache.get(key)
  if (pending === undefined) {
    pending = loginCookie(remote).catch(() => null)
    cookieCache.set(key, pending)
  }
  return pending
}

export function clearRemoteProfileCache(): void {
  cookieCache.clear()
}

/** Builds the POST route proxy descriptor that follows the live remote profile config. */
export function routeProxyOf(config: unknown): RouteProxy {
  return {
    active: () => remoteProfileOf(config) !== null,
    handle: request => {
      const remote = remoteProfileOf(config)
      return remote === null ? Promise.resolve(null) : proxyRemoteRoute(request, remote)
    },
  }
}

/** Fetches a path from the remote DSH profile, exchanging its web token for a cookie once. */
export async function fetchRemoteProfile(remote: RemoteProfile, path: string, init: RequestInit = {}): Promise<Response> {
  const base = baseUrlOf(remote)
  const origin = new URL(base).origin
  let response: Response | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = new Headers(init.headers)
    headers.set('origin', origin)
    headers.set('referer', `${base}/`)
    const cookie = await cookieFor(remote, attempt > 0)
    if (cookie !== null) headers.set('cookie', cookie)
    response = await fetch(`${base}${path}`, { ...init, headers, redirect: 'manual' })
    if ((response.status === 401 || response.status === 403) && remote.token !== '' && attempt === 0) continue
    break
  }
  if (response === null) throw new Error('remote profile request was not sent')
  return response
}

/** Relays an upstream response without forwarding set-cookie or other origin-bound headers. */
export function relayRemoteResponse(upstream: Response): Response {
  const headers = new Headers()
  const contentType = upstream.headers.get('content-type')
  if (contentType !== null) headers.set('content-type', contentType)
  headers.set('cache-control', 'no-store')
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers })
}

function remoteFailure(): Response {
  return Response.json(
    { ok: false, error: { code: 'dsh-context/remote-profile', message: 'remote Superagent profile is unreachable or rejected the configured token' } },
    { status: 502, headers: { 'cache-control': 'no-store' } },
  )
}

/** Proxies a dsh-context POST route to the configured remote profile. */
export async function proxyRemoteRoute(request: Request, remote: RemoteProfile): Promise<Response> {
  try {
    let path: string
    try {
      const url = new URL(request.url)
      path = `${url.pathname}${url.search}`
    } catch {
      if (!request.url.startsWith('/')) throw new Error('route request URL is not addressable')
      path = request.url
    }
    const headers = new Headers()
    const contentType = request.headers.get('content-type')
    if (contentType !== null) headers.set('content-type', contentType)
    headers.set('accept', request.headers.get('accept') ?? 'application/json')
    headers.set(REMOTE_PROXY_HEADER, '1')
    const init: RequestInit = { method: request.method, headers }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const body = await request.arrayBuffer()
      if (body.byteLength > 0) init.body = body
    }
    return relayRemoteResponse(await fetchRemoteProfile(remote, path, init))
  } catch {
    return remoteFailure()
  }
}

const FLEET_TIMEOUT_MS = 10_000

/** Fetches the Superagent fleet from the remote profile or this profile's own origin. */
export async function fetchFleet(remote: RemoteProfile | null, request: Request): Promise<Response> {
  try {
    if (remote !== null) {
      const headers = new Headers({ 'x-orchestrator-request': '1', accept: 'application/json', [REMOTE_PROXY_HEADER]: '1' })
      const upstream = await fetchRemoteProfile(remote, '/orchestrator/api/fleet', { method: 'GET', headers, signal: AbortSignal.timeout(FLEET_TIMEOUT_MS) })
      return relayRemoteResponse(upstream)
    }
    const origin = localOriginOf(request)
    if (origin === null) return remoteFailure()
    const headers = new Headers({ 'x-orchestrator-request': '1', accept: 'application/json' })
    const cookie = request.headers.get('cookie')
    if (cookie !== null) headers.set('cookie', cookie)
    const upstream = await fetch(`${origin}/orchestrator/api/fleet`, { method: 'GET', headers, signal: AbortSignal.timeout(FLEET_TIMEOUT_MS) })
    return relayRemoteResponse(upstream)
  } catch {
    return remoteFailure()
  }
}

function localOriginOf(request: Request): string | null {
  // The host route can see a synthetic request URL (for example localhost without the web port), while the Host
  // header carries the authority that actually reached this DSH web server and matches its auth cookie.
  const host = request.headers.get('host')
  if (host !== null && host !== '') return `http://${host}`
  try {
    const parsed = new URL(request.url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin
  } catch {}
  return null
}
