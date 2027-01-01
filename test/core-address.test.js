const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { world, release, json } = require('./helpers')
const { hostnames } = require('../src/engine/services')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' }
const local = { target: 'on-premise', database: 'mysql' }

async function setup(options) {
  const context = await world(options)
  const { create } = context
  const installer = create()
  installer.setOwner('owner@example.com')
  return { ...context, installer }
}

test('Core has its own address and every app is bound to it', async () => {
  const { installer, requests, commands } = await setup()
  await installer.install(cloud)
  const deploys = commands.filter(entry => entry.config)
  const [core] = deploys
  assert.equal(core.config.name, 'blasto-core')
  assert.equal(core.config.workers_dev, false)
  assert.equal(core.config.preview_urls, false)
  assert.equal(core.config.services, undefined)
  for (const id of ['bots', 'pulse', 'vibe', 'command-center'])
    assert.deepEqual(deploys.find(({ config }) => config.name === 'blasto-' + id).config.services, [{ binding: 'CORE', service: 'blasto-core' }])
  // The owner and the app registrations reach Core only after it has its address.
  const attached = requests.findIndex(({ url }) => url.endsWith('/blasto-core/domains/records'))
  const first = requests.findIndex(({ url }) => url.startsWith('https://core.example.com/'))
  assert.ok(attached >= 0 && attached < first)
  const routes = requests.filter(({ url }) => url.endsWith('/domains/records'))
  assert.equal(routes.length, 5)
  assert.match(routes.find(({ body }) => body.origins[0].hostname === 'core.example.com').url, /blasto-core\/domains/)
  assert.ok(!fs.readdirSync(installer.store.path('deploy')).some(file => file.includes('secrets')))
})

for (const domain of [undefined, 'example.com']) test('Docker publishes Core only through the gateway for ' + (domain || 'localhost'), async () => {
  const { installer } = await setup()
  const result = await installer.install({ ...local, domain })
  const read = name => fs.readFileSync(installer.store.path('server', name), 'utf8')
  const { core, gateway, bots } = JSON.parse(read('compose.json')).services
  // The image of Core listens on its own port in the network of the gateway.
  assert.equal(core.command, undefined)
  assert.equal(core.ports, undefined)
  assert.equal(core.network_mode, 'service:gateway')
  assert.equal(bots.environment.CORE_URL, result.urls.core)
  if (domain) assert.match(read('Caddyfile'), /core.example.com \{\s+reverse_proxy 127.0.0.1:8765/)
  else assert.ok(gateway.ports.includes('127.0.0.1:8765:8765'))
})

test('missing artifacts and Worker conflicts stop before provisioning', async () => {
  const { installer, requests, releaseFile } = await setup()
  const offered = JSON.parse(fs.readFileSync(releaseFile, 'utf8'))
  delete offered.images.core
  delete offered.packages.core
  fs.writeFileSync(releaseFile, JSON.stringify(offered))
  for (const choice of [local, cloud]) await assert.rejects(installer.install(choice), { code: 'packageMissing', vars: { app: 'core' } })
  assert.ok(!requests.some(({ method }) => method === 'POST'))
  const conflict = await setup({ scripts: ['blasto-core'] })
  await assert.rejects(conflict.installer.check(cloud), { code: 'appExists' })
})

// An earlier version gave the address of Core to another Worker of the same install.
const front = { hostname: 'blasto-core.example.com', service: 'blasto-front', zone_id: 'zone-example.com' }
async function older(coreDomain, options) {
  const context = await setup({ coreDomain: { ...coreDomain }, scripts: ['blasto-core', 'blasto-front'], ...options })
  context.installer.store.update({ install: cloud, domain: cloud.domain, hosts: hostnames(cloud.domain, 'blasto-'),
    deployed: { 'blasto-core': true, 'blasto-front': true } })
  return context
}
const moves = ({ requests }) => requests.filter(({ body }) => body?.override_existing_origin)

test('a repair moves the address of Core from another Worker of the same install', async () => {
  const context = await older(front)
  const { installer } = context
  const result = await installer.install(installer.saved)
  assert.equal(result.urls.core, 'https://' + front.hostname)
  const [move, ...rest] = moves(context)
  assert.deepEqual(rest, [])
  assert.match(move.url, /blasto-core\/domains\/records$/)
  assert.equal(move.body.override_existing_dns_record, false)
  assert.equal(move.body.origins[0].hostname, front.hostname)
})

test('a foreign origin or mismatched hostname cannot be transferred', async () => {
  for (const mismatch of [{ service: 'another-app' }, { hostname: 'other.example.com' }, { zone_id: 'other' }]) {
    const context = await older({ ...front, ...mismatch })
    await assert.rejects(context.installer.install(cloud), { code: 'addressesTaken' })
    assert.deepEqual(moves(context), [])
  }
})

test('a repair with existing Hyperdrive moves the address without provisioning again', async () => {
  const context = await older(front)
  const { installer, questions, requests } = context
  installer.store.update({ install: { ...cloud, database: 'mysql' }, hyperdriveId: 'existing' })
  await installer.install(installer.saved)
  assert.equal(moves(context).length, 1)
  assert.deepEqual(questions, [])
  assert.ok(!requests.some(({ method, url }) => method === 'POST' && url.includes('/hyperdrive/configs')))
})

test('an update that fails gives the address back before the older version of Core returns', async () => {
  const coreDomain = { hostname: 'core.example.com', service: 'blasto-core', zone_id: 'zone-example.com' }
  // Pulse 1.1.0 never becomes healthy.
  const answer = ({ url, live, app }) => app === 'pulse' && url.pathname === '/api/health' && live['blasto-pulse'] === 'blasto-pulse#2'
    ? json({ safe_mode: true }) : undefined
  const context = await setup({ coreDomain, answer })
  const { installer, requests, live, create, releaseFile, dir } = context
  await installer.install(cloud)
  coreDomain.service = 'blasto-front'
  live['blasto-front'] = 'blasto-front#1'
  installer.store.update({ deployed: { ...installer.store.state.deployed, 'blasto-front': true } })
  fs.writeFileSync(releaseFile, JSON.stringify(await release(dir, '1.1.0')))
  requests.length = 0
  await assert.rejects(create().update(), { code: 'updateUndone' })
  const [away, back, ...rest] = moves(context)
  assert.deepEqual(rest, [])
  assert.match(away.url, /blasto-core\/domains\/records$/)
  assert.match(back.url, /blasto-front\/domains\/records$/)
  assert.equal(coreDomain.service, 'blasto-front')
  assert.ok(requests.indexOf(back) < requests.findIndex(({ url, method }) => method === 'POST' && url.includes('/blasto-core/deployments')))
  assert.equal(live['blasto-core'], 'blasto-core#1')
})
