// Runs the companion Workers with the web APIs of Node and an SQLite database in memory.
const test = require('node:test')
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')

const env = { ADMIN_API_URL: 'https://admin.example.com', BLASTO_INVITE_SERVICE_SECRET: 'service-secret', LICENSE_TENANT_ID: 'tenant-1' }
const owner = { email: 'Owner@example.com', password: 'a-long-password', invite_code: 'invite-code' }
const origin = 'https://command.example.com'

async function identity(t, admin = () => Response.json({ ok: true, data: { redeemed: true } })) {
  const { IdentityDO } = await import('../src/engine/workers/command-center-identity.mjs')
  const database = new DatabaseSync(':memory:')
  const object = new IdentityDO({ storage: { sql: { exec: (sql, ...values) => database.prepare(sql).all(...values) } } }, env)
  const redeemed = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    redeemed.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) })
    return admin()
  })
  const call = (method, path, { body, cookie, headers } = {}) => object.fetch(new Request(origin + path, { method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...headers }, body: body && JSON.stringify(body) }))
  return { call, redeemed }
}
const cookieOf = response => response.headers.getSetCookie()[0].split(';')[0]

test('the owner is claimed once with an invite and can then open Command Center', async t => {
  const { call, redeemed } = await identity(t)
  assert.equal((await call('GET', '/session')).status, 401)
  assert.equal((await (await call('GET', '/api/auth/me')).json()).setup_required, true)
  const setup = await call('POST', '/api/auth/setup', { body: owner })
  assert.equal(setup.status, 200)
  assert.match(setup.headers.getSetCookie()[0], /^__Host-.*; Path=\/; HttpOnly; Secure; SameSite=Lax/)
  const [{ url, headers, body }] = redeemed
  assert.equal(url, 'https://admin.example.com/api/v1/invites/redeem')
  assert.equal(headers['X-Blasto-Service-Secret'], 'service-secret')
  assert.deepEqual(body, { code: 'INVITE-CODE', email: 'owner@example.com', username: 'owner@example.com', product: 'command-center' })

  const session = await (await call('GET', '/session', { cookie: cookieOf(setup) })).json()
  assert.equal(session.identity.tenant_id, 'tenant-1')
  assert.equal(session.identity.role, 'owner')
  assert.equal(session.manifest.tenant_id, 'tenant-1')
  assert.equal(session.surface, 'web')
  assert.equal((await call('POST', '/api/auth/setup', { body: owner })).status, 409)
  assert.equal(redeemed.length, 1)

  const login = await call('POST', '/api/auth/login', { body: { username: 'owner@example.com', password: owner.password } })
  const cookie = cookieOf(login)
  assert.equal((await call('GET', '/session', { cookie })).status, 200)
  assert.equal((await call('POST', '/api/auth/logout', { cookie, body: {} })).status, 200)
  assert.equal((await call('GET', '/session', { cookie })).status, 401)
})

test('without an accepted invite nobody becomes the owner', async t => {
  const { call } = await identity(t, () => Response.json({ ok: false }, { status: 410 }))
  assert.equal((await call('POST', '/api/auth/setup', { body: { ...owner, invite_code: '' } })).status, 400)
  assert.equal((await call('POST', '/api/auth/setup', { body: { ...owner, password: 'short' } })).status, 400)
  assert.equal((await call('POST', '/api/auth/setup', { body: owner })).status, 410)
  assert.equal((await (await call('GET', '/api/auth/me')).json()).setup_required, true)
})

test('wrong passwords are limited and other sites are refused', async t => {
  const { call } = await identity(t)
  await call('POST', '/api/auth/setup', { body: owner })
  const wrong = { username: owner.email, password: 'wrong' }
  assert.equal((await call('POST', '/api/auth/login', { body: wrong, headers: { Origin: 'https://other.example.org' } })).status, 403)
  const statuses = []
  for (let attempt = 0; attempt < 11; attempt++) statuses.push((await call('POST', '/api/auth/login', { body: wrong })).status)
  assert.deepEqual(statuses, [...Array(10).fill(401), 429])
})

test('the sign-in page follows the language of the browser', async t => {
  const { call } = await identity(t)
  assert.match(await (await call('GET', '/api/auth/login')).text(), /Sign in to Command Center/)
  const spanish = await call('GET', '/api/auth/login', { headers: { 'Accept-Language': 'es-MX,es;q=0.9' } })
  assert.match(await spanish.text(), /Inicie sesión en Command Center/)
})

test('the scheduled Worker sends one heartbeat per service and reports a refusal', async t => {
  const { default: worker } = await import('../src/engine/workers/vibe-heartbeat.mjs')
  const sent = []
  let status = 200
  t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
    sent.push([url, headers.Authorization, JSON.parse(body).service])
    return new Response(null, { status })
  })
  const tokens = { VIBE_URL: 'https://vibe.example.com', VIBE_WORKER_TOKEN: 'one', VIBE_CORE_TOKEN: 'two', VIBE_BOTS_TOKEN: 'three' }
  await worker.scheduled({}, tokens)
  const url = 'https://vibe.example.com/api/setup/heartbeat'
  assert.deepEqual(sent, [[url, 'Bearer one', 'worker'], [url, 'Bearer two', 'core'], [url, 'Bearer three', 'bots']])
  status = 403
  await assert.rejects(worker.scheduled({}, tokens), /403 for worker/)
})

test('the scheduled Worker reaches Vibe through its service binding', async t => {
  const { default: worker } = await import('../src/engine/workers/vibe-heartbeat.mjs')
  const publicFetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }))
  const VIBE = {
    sent: [],
    async fetch(url, { headers, body }) {
      this.sent.push([url, headers.Authorization, JSON.parse(body).service])
      return new Response(null)
    },
  }
  await worker.scheduled({}, { VIBE, VIBE_URL: 'https://vibe.example.com', VIBE_WORKER_TOKEN: 'one', VIBE_CORE_TOKEN: 'two', VIBE_BOTS_TOKEN: 'three' })
  const url = 'https://vibe.example.com/api/setup/heartbeat'
  assert.deepEqual(VIBE.sent, [[url, 'Bearer one', 'worker'], [url, 'Bearer two', 'core'], [url, 'Bearer three', 'bots']])
  assert.equal(publicFetch.mock.callCount(), 0)
})
