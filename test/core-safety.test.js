const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { world, packages } = require('./helpers')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' }
const local = { target: 'on-premise', database: 'mysql' }

async function setup(options) {
  const context = await world(options)
  const { create, grantFile } = context
  const installer = create({ env: { BLASTO_STACK_GRANT: grantFile, BLASTO_CORE_SAFETY: '1' } })
  await installer.signIn('en')
  return { ...context, installer, release: installer.account.grant.release }
}

function checkKeys(core, proxy) {
  const key = JSON.parse(proxy.CORE_SAFETY_PRIVATE_KEY)
  assert.equal(key.crv, 'Ed25519')
  const publicKey = crypto.createPublicKey({ key, format: 'jwk' }).export({ format: 'jwk' })
  assert.equal(core.BLASTO_CORE_SAFETY_PUBLIC_KEY, publicKey.x)
  assert.equal(core.BLASTO_CORE_SAFETY_REQUIRED, 'true')
  assert.ok(!JSON.stringify(core).includes(key.d))
}

test('only core-safety gets the Core hostname and a binding to private Core', async () => {
  const { installer, release, dir, requests, commands } = await setup()
  Object.assign(release.packages, await packages(dir, ['core-safety']))
  await installer.install(cloud)
  const deploys = commands.filter(entry => entry.config)
  const [, core, proxy] = deploys
  checkKeys(core.config.vars, proxy.secrets)
  assert.equal(proxy.config.vars.CORE_SAFETY_MODE, 'shadow')
  assert.equal(proxy.config.vars.CORE_SAFETY_FAIL_MODE, 'closed')
  assert.equal(core.config.workers_dev, false)
  assert.equal(core.config.preview_urls, false)
  assert.equal(proxy.config.d1_databases, undefined)
  assert.deepEqual(proxy.config.services, [{ binding: 'CORE_SERVICE', service: 'blasto-core' }])
  assert.deepEqual(deploys.at(-1).config.services, [{ binding: 'CORE', service: 'blasto-core-safety' }])
  const routes = requests.filter(({ url }) => url.endsWith('/domains/records'))
  assert.equal(routes.length, 6)
  assert.match(routes.find(({ body }) => body.origins[0].hostname === 'core.example.com').url, /blasto-core-safety\/domains/)
  assert.ok(!requests.some(({ url }) => url.includes('/blasto-core/domains')))
  assert.ok(!fs.readdirSync(installer.store.path('deploy')).some(file => file.includes('secrets')))
})

for (const domain of [undefined, 'example.com']) test('Docker keeps Core on loopback for ' + (domain || 'localhost'), async () => {
  const { installer, release, create } = await setup()
  release.images['core-safety'] = 'example.com/core-safety:1'
  const result = await installer.install({ ...local, domain })
  const read = name => fs.readFileSync(installer.store.path('server', name), 'utf8')
  const { core, gateway, bots, 'core-safety': proxy } = JSON.parse(read('compose.json')).services
  checkKeys(core.environment, proxy.environment)
  assert.deepEqual(core.command, ['ui', '--host', '127.0.0.1', '--port', '8766'])
  assert.equal(proxy.environment.UPSTREAM_CORE_URL, 'http://127.0.0.1:8766')
  assert.equal(proxy.environment.PORT, '8765')
  assert.equal(proxy.environment.CORE_SAFETY_MODE, 'shadow')
  assert.equal(proxy.environment.CORE_SAFETY_FAIL_MODE, 'closed')
  assert.equal(bots.environment.CORE_URL, result.urls.core)
  assert.ok(!gateway.ports.join().includes('8766'))
  if (domain) assert.match(read('Caddyfile'), /core.example.com \{\s+reverse_proxy 127.0.0.1:8765/)
  else assert.ok(gateway.ports.includes('127.0.0.1:8765:8765'))
  const retry = create()
  assert.equal((await retry.check({ ...local, domain })).safetyMode, 'shadow')
  assert.equal(retry.store.secrets.safetyKey, proxy.environment.CORE_SAFETY_PRIVATE_KEY)
})

test('missing artifacts and Worker conflicts stop before provisioning', async () => {
  const { installer, requests } = await setup()
  for (const choice of [local, cloud]) await assert.rejects(installer.install(choice), { code: 'packageMissing' })
  assert.ok(!requests.some(({ method }) => method === 'POST'))
  const conflict = await setup({ scripts: ['blasto-core-safety'] })
  await assert.rejects(conflict.installer.check(cloud), { code: 'appExists' })
})

test('retries preserve routing and invalid settings cannot silently disable protection', () => {
  const { safetyMode } = require('../src/engine/core-safety')
  const enabled = { BLASTO_CORE_SAFETY: '1' }
  assert.equal(safetyMode({}), undefined)
  assert.equal(safetyMode({ ...enabled, CORE_SAFETY_MODE: 'enforce' }), 'enforce')
  assert.throws(() => safetyMode(enabled, { database: 'mysql' }), { code: 'installDifferent' })
  assert.throws(() => safetyMode({ BLASTO_CORE_SAFETY: '0' }, { safetyMode: 'shadow' }), { code: 'installDifferent' })
  assert.throws(() => safetyMode({ ...enabled, CORE_SAFETY_FAIL_MODE: 'open' }), { code: 'safetyConfig' })
})
