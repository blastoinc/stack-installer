const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { world } = require('./helpers')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' }
const local = { target: 'on-premise', database: 'mysql' }

async function setup(options) {
  const context = await world(options)
  const { create } = context
  const installer = create()
  await installer.signIn('en')
  return { ...context, installer, release: installer.account.grant.release }
}

function checkKeys(core, proxy) {
  const key = JSON.parse(proxy.SIGNING_JWK)
  assert.equal(key.crv, 'Ed25519')
  const publicKey = crypto.createPublicKey({ key, format: 'jwk' }).export({ format: 'jwk' })
  assert.equal(core.BLASTO_CORE_SAFETY_PUBLIC_KEY, publicKey.x)
  assert.equal(core.BLASTO_CORE_SAFETY_REQUIRED, 'true')
  assert.ok(!JSON.stringify(core).includes(key.d))
}

test('only core-safety gets the Core hostname and a binding to private Core', async () => {
  const { installer, requests, commands } = await setup()
  await installer.install(cloud)
  const deploys = commands.filter(entry => entry.config)
  const [core, proxy] = deploys
  checkKeys(core.config.vars, proxy.secrets)
  assert.equal(proxy.config.vars.CORE_SAFETY_MODE, 'enforce')
  assert.equal(proxy.config.vars.CORE_SAFETY_FAIL_MODE, 'closed')
  assert.equal(core.config.workers_dev, false)
  assert.equal(core.config.preview_urls, false)
  assert.deepEqual(proxy.config.ai, { binding: 'AI' })
  assert.equal(proxy.config.d1_databases, undefined)
  assert.deepEqual(proxy.config.services, [{ binding: 'CORE_SERVICE', service: 'blasto-core' }])
  // Every app asks Core through core-safety. Nothing else may bind to private Core.
  for (const id of ['admin', 'bots', 'pulse', 'vibe', 'command-center'])
    assert.deepEqual(deploys.find(({ config }) => config.name === 'blasto-' + id).config.services, [{ binding: 'CORE', service: 'blasto-core-safety' }])
  assert.deepEqual(deploys.filter(({ config }) => config.services?.some(({ service }) => service === 'blasto-core')), [proxy])
  // The owner and the app registrations reach Core only after core-safety has its address.
  const attached = requests.findIndex(({ url }) => url.endsWith('/blasto-core-safety/domains/records'))
  const first = requests.findIndex(({ url }) => url.startsWith('https://core.example.com/'))
  assert.ok(attached >= 0 && attached < first)
  const routes = requests.filter(({ url }) => url.endsWith('/domains/records'))
  assert.equal(routes.length, 6)
  assert.match(routes.find(({ body }) => body.origins[0].hostname === 'core.example.com').url, /blasto-core-safety\/domains/)
  assert.ok(!requests.some(({ url }) => url.includes('/blasto-core/domains')))
  assert.ok(!fs.readdirSync(installer.store.path('deploy')).some(file => file.includes('secrets')))
})

for (const domain of [undefined, 'example.com']) test('Docker keeps Core on loopback for ' + (domain || 'localhost'), async () => {
  const { installer, create } = await setup()
  const result = await installer.install({ ...local, domain })
  const read = name => fs.readFileSync(installer.store.path('server', name), 'utf8')
  const { core, gateway, bots, 'core-safety': proxy } = JSON.parse(read('compose.json')).services
  checkKeys(core.environment, proxy.environment)
  assert.deepEqual(core.command, ['ui', '--host', '127.0.0.1', '--port', '8766'])
  assert.equal(proxy.environment.UPSTREAM_CORE_URL, 'http://127.0.0.1:8766')
  assert.equal(proxy.environment.PORT, '8765')
  assert.equal(proxy.environment.CORE_SAFETY_MODE, 'enforce')
  assert.equal(proxy.environment.CORE_SAFETY_FAIL_MODE, 'closed')
  assert.equal(bots.environment.CORE_URL, result.urls.core)
  assert.ok(!gateway.ports.join().includes('8766'))
  if (domain) assert.match(read('Caddyfile'), /core.example.com \{\s+reverse_proxy 127.0.0.1:8765/)
  else assert.ok(gateway.ports.includes('127.0.0.1:8765:8765'))
  const retry = create()
  assert.equal((await retry.check({ ...local, domain })).safetyMode, 'enforce')
  assert.equal(retry.store.secrets.safetyKey, proxy.environment.SIGNING_JWK)
})

test('missing artifacts and Worker conflicts stop before provisioning', async () => {
  const { installer, requests, release } = await setup()
  delete release.images['core-safety']
  delete release.packages['core-safety']
  for (const choice of [local, cloud]) await assert.rejects(installer.install(choice), { code: 'packageMissing' })
  assert.ok(!requests.some(({ method }) => method === 'POST'))
  const conflict = await setup({ scripts: ['blasto-core-safety'] })
  await assert.rejects(conflict.installer.check(cloud), { code: 'appExists' })
})

test('the installer rejects attempts to weaken protection before provisioning', async () => {
  const { installer, requests, commands } = await setup()
  for (const setting of [{ BLASTO_CORE_SAFETY: '0' }, { CORE_SAFETY_MODE: 'shadow' }, { CORE_SAFETY_FAIL_MODE: 'open' }]) {
    installer.env = setting
    for (const choice of [local, cloud]) await assert.rejects(installer.install(choice), { code: 'safetyConfig' })
  }
  assert.deepEqual(requests, [])
  assert.deepEqual(commands, [])
})

for (const safetyMode of [undefined, 'shadow']) test('Docker upgrades saved mode ' + safetyMode, async () => {
  const { installer, create } = await setup()
  installer.store.update({ started: true, install: { ...local, accountId: null, domain: null, safetyMode } })
  const first = await installer.install(installer.saved)
  assert.equal(installer.saved.safetyMode, 'enforce')
  const retry = create()
  await retry.signIn('en')
  assert.deepEqual(await retry.install(retry.saved), first)
  const { services } = JSON.parse(fs.readFileSync(retry.store.path('server', 'compose.json')))
  checkKeys(services.core.environment, services['core-safety'].environment)
  assert.equal(services['core-safety'].environment.SIGNING_JWK, installer.store.secrets.safetyKey)
  assert.equal(services['core-safety'].environment.CORE_SAFETY_MODE, 'enforce')
})

const legacy = { hostname: 'blasto-core.example.com', service: 'blasto-core', zone_id: 'zone-example.com' }
async function upgrade(coreDomain) {
  const context = await setup({ coreDomain, scripts: ['blasto-core'] })
  const { hostnames } = require('../src/engine/services')
  context.installer.store.update({ install: cloud, domain: cloud.domain, hosts: hostnames(cloud.domain, 'blasto-'),
    deployed: { 'blasto-core': true } })
  return context
}

test('Cloudflare upgrades only the saved Core hostname and preserves the address', async () => {
  const { installer, requests } = await upgrade(legacy)
  const result = await installer.install(installer.saved)
  assert.equal(result.urls.core, 'https://' + legacy.hostname)
  assert.equal(installer.saved.safetyMode, 'enforce')
  const moves = requests.filter(({ body }) => body?.override_existing_origin)
  assert.equal(moves.length, 1)
  assert.match(moves[0].url, /blasto-core-safety\/domains\/records$/)
  assert.equal(moves[0].body.override_existing_dns_record, false)
  assert.equal(moves[0].body.origins[0].hostname, legacy.hostname)
})

test('a foreign origin or mismatched hostname cannot be transferred on upgrade', async () => {
  for (const mismatch of [{ service: 'another-app' }, { hostname: 'other.example.com' }, { zone_id: 'other' }]) {
    const { installer, requests } = await upgrade({ ...legacy, ...mismatch })
    await assert.rejects(installer.install(cloud), { code: 'addressesTaken' })
    assert.ok(!requests.some(({ body }) => body?.override_existing_origin))
  }
})

test('upgrading with existing Hyperdrive records enforcement without provisioning again', async () => {
  const { installer, questions, requests } = await upgrade(legacy)
  installer.store.update({ install: { ...cloud, database: 'mysql' }, hyperdriveId: 'existing' })
  await installer.install(installer.saved)
  assert.equal(installer.saved.safetyMode, 'enforce')
  assert.deepEqual(questions, [])
  assert.ok(!requests.some(({ method, url }) => method === 'POST' && url.includes('/hyperdrive/configs')))
})
