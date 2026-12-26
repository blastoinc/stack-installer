const test = require('node:test')
const assert = require('node:assert/strict')
const { Account, validateGrant } = require('../src/engine/account')
const { json } = require('./helpers')

const device = { device_code: 'device', user_code: 'ABCD-1234', expires_in: 60, interval: 1,
  verification_uri_complete: 'https://admin.blasto.dev/device?code=ABCD-1234' }
const grant = { account: { email: 'owner@example.com' }, release: { version: '1.0.0' },
  license: { key: 'key', public_key: 'public', server: 'https://admin.blasto.dev' } }

function account(replies) {
  const calls = [], waits = [], pages = []
  const value = new Account({ env: {}, sleep: async ms => waits.push(ms), fetch: async (url, options) => {
    calls.push({ url, options })
    return replies.shift()
  } })
  return { value, calls, waits, pages, ui: { browser: page => pages.push(page) } }
}
const code = expected => error => error.code === expected

test('grant validation trims an optional license tenant and omits empty values', () => {
  for (const tenant_id of [undefined, null, '  ', ' tenant-1 ']) {
    const result = validateGrant({ ...grant, license: { ...grant.license, tenant_id } })
    assert.deepEqual(result.license, tenant_id?.trim() ? { ...grant.license, tenant_id: 'tenant-1' } : grant.license)
  }
})

test('Blasto Free is an active plan for Vibe and Core', () => {
  const result = validateGrant({
    ...grant, license: { ...grant.license, plan: 'free', products: ['core', 'vibe'] },
  })
  assert.equal(result.license.plan, 'free')
  assert.equal(result.license.users, '1')
  assert.equal(result.license.projects, '1')
  assert.equal(result.license.workers, '1')
  assert.equal(validateGrant({ ...grant, plan: 'free' }).license.plan, 'free')
  assert.throws(() => validateGrant({
    ...grant, license: { ...grant.license, plan: 'free', products: ['core'] },
  }), error => error.code === 'planIncomplete')
})

test('browser sign-in polls, slows down and then retrieves the license', async () => {
  const { value, calls, waits, pages, ui } = account([
    json({ ok: true, data: device }), json({ ok: false, error: 'authorization_pending' }, 400),
    json({ ok: false, error: 'slow_down' }, 400),
    json({ ok: true, data: { access_token: 'access', account: { email: 'owner@example.com' } } }), json({ ok: true, data: grant }),
  ])
  assert.deepEqual(await value.signIn(ui, 'es'), { email: 'owner@example.com' })
  assert.equal(pages[0].code, 'ABCD-1234')
  assert.deepEqual(waits, [1000, 1000, 6000])
  assert.equal((await value.entitlements('cloudflare')).license.key, 'key')
  assert.equal(calls.at(-1).url, 'https://admin.blasto.dev/api/v1/installer/grant?target=cloudflare')
  assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer access')
})

test('a grant is fetched again when the install target changes', async () => {
  const cloud = { ...grant, release: { version: '1.0.0', packages: { core: { url: 'https://example.com/core.tgz', sha256: 'a'.repeat(64) } } } }
  const local = { ...grant, release: { version: '1.0.0', images: { core: 'registry.blasto.dev/core:1.0.0' } } }
  const { value, calls } = account([json({ ok: true, data: cloud }), json({ ok: true, data: local })])
  value.token = 'access'
  assert.equal((await value.entitlements('cloudflare')).release.packages.core.url, 'https://example.com/core.tgz')
  assert.equal((await value.entitlements('cloudflare')).release.packages.core.url, 'https://example.com/core.tgz')
  assert.equal((await value.entitlements('on-premise')).release.images.core, 'registry.blasto.dev/core:1.0.0')
  assert.deepEqual(calls.map(({ url }) => url), [
    'https://admin.blasto.dev/api/v1/installer/grant?target=cloudflare',
    'https://admin.blasto.dev/api/v1/installer/grant?target=on-premise',
  ])
})

test('account problems have their own explanations', async () => {
  const start = json => account([json])
  await assert.rejects(start(new Response('', { status: 404 })).value.signIn({}), code('accountUnavailable'))
  const foreign = account([json({ data: { ...device, verification_uri_complete: 'https://example.com/' } })])
  await assert.rejects(foreign.value.signIn(foreign.ui), code('accountResponse'))
  assert.deepEqual(foreign.pages, [])
  const denied = account([json({ data: device }), json({ error: 'access_denied' }, 400)])
  await assert.rejects(denied.value.signIn(denied.ui), code('accountDenied'))
  for (const [error, expected] of [['no_license', 'noLicense'], ['access_pending', 'accessPending'],
    ['plan_incomplete', 'planIncomplete'], ['INSTALLER_RELEASE_UNAVAILABLE', 'releaseUnavailable']]) {
    const { value } = account([json({ error }, 403)])
    value.token = 'access'
    await assert.rejects(value.entitlements('cloudflare'), code(expected))
  }
})
