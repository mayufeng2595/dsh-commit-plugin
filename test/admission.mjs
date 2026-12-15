import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { apply } from '../index.js'

/**
 * The request-level admission gate. `config` is the cheapest method to probe it
 * with: it answers before any git runs, so a refusal is unambiguous.
 */

/**
 * Install the plugin against a host whose connection service is `connection`,
 * and serve its route over a real loopback listener.
 * @param {object | undefined} connection - what `ctx.get('connection')` answers with.
 * @param {object} [peer] - the admitted Peer the host passes to the handler.
 * @returns {Promise<{ origin: string, route: object, warnings: string[], close: () => Promise<void> }>} mounted surface.
 */
async function mount(connection, peer) {
  let route
  const warnings = []
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    on: () => () => {},
    inject: () => {},
    logger: { warn: (message) => warnings.push(message) },
    webServer: { register: (registered) => { route = registered; return () => {} } },
    // Cordis reads a service through `get` with no inject declaration needed.
    get: (name) => (name === 'connection' ? connection : undefined),
  }
  apply(ctx, { agentCommit: 'forbid' })

  const server = createServer((req, res) => { void route.handler(req, res, peer) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    route,
    warnings,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

/**
 * POST one method and report the status and error code the plugin chose.
 * @param {string} origin - mounted API origin.
 * @param {string} method - route method segment.
 * @param {Record<string, string>} [headers] - extra request headers.
 * @returns {Promise<{ status: number, body: any }>} the response.
 */
async function post(origin, method, headers = {}) {
  const response = await fetch(`${origin}/dsh-git-commit/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  })
  return { status: response.status, body: await response.json() }
}

/** A connection service whose request-time predicate answers `verdict`. */
const predicate = (verdict) => ({ requestRejection: () => verdict })
/** A connection service whose request-time predicate throws. */
const thrower = () => ({ requestRejection: () => { throw new Error('no such service') } })

const CROSS_SITE = { 'sec-fetch-site': 'cross-site' }

// The route states its host policy alongside its path.
const noService = await mount(undefined)
assert.equal(noService.route.path, '/dsh-git-commit/api')
assert.equal(noService.route.auth, 'required')

// A host with no connection service is served by this plugin's own fence.
assert.equal((await post(noService.origin, 'config')).status, 200)
assert.equal((await post(noService.origin, 'config', CROSS_SITE)).status, 403)
await noService.close()

// The host admits and the request is same-origin: served, and the host's verdict
// never overrides this plugin's own fence in either direction.
const allowed = await mount(predicate(undefined))
assert.deepEqual((await post(allowed.origin, 'config')).body, { ok: true, data: { placement: 'tab' } })
assert.equal((await post(allowed.origin, 'config', CROSS_SITE)).status, 403)
await allowed.close()

// A refusal travels with the host's own status and code.
for (const status of [401, 403]) {
  const refused = await mount(predicate(status))
  const result = await post(refused.origin, 'config')
  console.log(`requestRejection -> ${status}`, result.status, result.body)
  assert.equal(result.status, status)
  assert.equal(result.body.ok, false)
  assert.equal(result.body.error.code, status === 401 ? 'unauthorized' : 'forbidden')
  await refused.close()
}

// Anything outside the documented `401 | 403 | undefined` shape is a refusal,
// as is a host check that throws.
for (const verdict of ['yes', 0, 500, null, {}, []]) {
  const odd = await mount(predicate(verdict))
  assert.equal((await post(odd.origin, 'config')).status, 403, `verdict ${JSON.stringify(verdict)}`)
  await odd.close()
}

const crashed = await mount(thrower())
assert.equal((await post(crashed.origin, 'config')).status, 403)
assert.ok(crashed.warnings.some(line => line.includes('host admission check failed closed')))
await crashed.close()

// Hosts from 0.2.3 on dropped the predicate for admit(), which answers with a
// Peer or a rejection.
const admitted = await mount({ admit: () => ({ peer: { id: 'browser' } }) })
assert.equal((await post(admitted.origin, 'config')).status, 200)
await admitted.close()

// Hosts from 0.3.0 on pass the admitted Peer to the handler. A host whose
// `ctx.connection` would throw when reached through this plugin's fiber (its
// traceable proxy resolves `connection.authentication` against the caller's
// inject set) must still serve, because the host already authorized the route.
const withPeer = await mount({
  admit: () => { throw new Error('cannot get property "connection.authentication" without inject') },
}, { id: 'browser' })
assert.equal((await post(withPeer.origin, 'config')).status, 200)
assert.equal(withPeer.warnings.length, 0)
assert.equal((await post(withPeer.origin, 'config', CROSS_SITE)).status, 403)
await withPeer.close()

const deniedAdmission = await mount({ admit: () => ({ rejection: 401 }) })
const denied = await post(deniedAdmission.origin, 'config')
console.log('admit -> rejection 401', denied.status, denied.body)
assert.equal(denied.status, 401)
assert.equal(denied.body.error.code, 'unauthorized')
await deniedAdmission.close()

for (const connection of [
  { admit: () => ({ rejection: 403 }) },
  { admit: () => ({ rejection: 503 }) },
  { admit: () => ({ rejection: undefined }) },
  { admit: () => undefined },
  { admit: () => { throw new Error('disposed') }, requestRejection: undefined },
]) {
  const hostile = await mount(connection)
  assert.equal((await post(hostile.origin, 'config')).status, 403, JSON.stringify(Object.keys(connection)))
  await hostile.close()
}

// A connection service with neither entry point is not an admission gate: it is
// reported, and the plugin's own fence carries on alone.
const silent = await mount({ createPeer: () => ({}) })
assert.equal((await post(silent.origin, 'config')).status, 200)
assert.ok(silent.warnings.some(line => line.includes('offers no admission check')))
assert.equal((await post(silent.origin, 'config', CROSS_SITE)).status, 403)
await silent.close()

console.log('admission gate ok')
