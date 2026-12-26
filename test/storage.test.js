const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { world } = require('./helpers')
const { composeFile, caddyfile } = require('../src/engine/compose')
const { grant, tempDir } = require('./helpers')
const { safetySettings } = require('../src/engine/core-safety')
const { Store } = require('../src/engine/store')
const { publicUrls } = require('../src/engine/services')
const { normalizeStorage, installDefaults, chosenStorage } = require('../src/engine/storage')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' }
const onPremise = { target: 'on-premise', domain: null, database: 'mysql' }
const secret = name => name + '-secret'
const code = expected => error => error.code === expected

test('the default storage choice is R2 on Cloudflare and local disk on your own server', () => {
  assert.deepEqual(installDefaults('cloudflare'), { database: 'mysql', storage: 'r2', email: 'later' })
  assert.deepEqual(installDefaults('on-premise'), { database: 'mysql', storage: 'local', email: 'later' })
  assert.equal(chosenStorage({ target: 'cloudflare' }), 'r2')
  assert.equal(chosenStorage({ target: 'on-premise' }), 'local')
  assert.equal(chosenStorage({ storage: 'local', target: 'cloudflare' }), 'local')
  assert.equal(chosenStorage({ target: 'cloudflare', started: true }), 'local')
  assert.equal(chosenStorage({ target: 'cloudflare', saved: 'r2', started: true }), 'r2')
  assert.deepEqual(normalizeStorage({ target: 'cloudflare' }), { storage: 'r2', storageDir: null, fileServers: null })
  assert.deepEqual(normalizeStorage({ target: 'on-premise' }), { storage: 'local', storageDir: null, fileServers: null })
  assert.equal(normalizeStorage({ storage: 'node' }).fileServers, 2)
  assert.throws(() => normalizeStorage({ storage: 'disk' }), code('choiceInvalid'))
})

test('on-premise keeps files on local disk without a cloud account', async () => {
  const { create } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install(onPremise)
  const { services } = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8').replaceAll('$$', '$'))
  assert.equal(services.core.environment.OBJECT_STORAGE_BACKEND, 'local')
  assert.equal(services.bots.environment.OBJECT_STORAGE_PATH, '/data/objects')
  assert.ok(services.core.volumes.includes('objects-data:/data/objects'))
  assert.equal(services['file-server-1'], undefined)
  assert.equal(installer.saved.storage, 'local')
})

test('a chosen local folder is mounted for the apps', async () => {
  const { create } = await world()
  const installer = create()
  await installer.signIn('en')
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blasto-objects-'))
  await installer.install({ ...onPremise, storage: 'local', storageDir })
  const { services } = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8').replaceAll('$$', '$'))
  assert.ok(services.admin.volumes.includes(storageDir + ':/data/objects'))
  assert.equal(installer.saved.storageDir, storageDir)
})

test('file_server nodes are load balanced on-premise', async () => {
  const { create } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...onPremise, storage: 'node', fileServers: 2 })
  const { services } = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8').replaceAll('$$', '$'))
  assert.equal(services.core.environment.OBJECT_STORAGE_BACKEND, 'node')
  assert.equal(services.core.environment.FILE_SERVER_URL, 'http://127.0.0.1:8090')
  assert.ok(services['file-server-1'] && services['file-server-2'])
  assert.equal(services['file-server-1'].environment.FILE_SERVER_TOKEN, installer.store.secrets.fileServerToken)
  const caddy = fs.readFileSync(installer.store.path('server', 'Caddyfile'), 'utf8')
  assert.match(caddy, /:8090 \{[\s\S]*lb_policy round_robin/)
  assert.ok(!JSON.stringify(services).includes('S3_ACCESS_KEY_ID'))
})

test('Cloudflare defaults to R2 and can keep local disk or file-server Workers', async () => {
  const r2 = (await world()).create()
  await r2.signIn('en')
  await r2.install(cloud)
  assert.equal(r2.saved.storage, 'r2')

  const local = (await world()).create()
  await local.signIn('en')
  await local.install({ ...cloud, storage: 'local' })
  assert.equal(local.saved.storage, 'local')

  const { create, commands, requests } = await world()
  const chosen = create()
  await chosen.signIn('en')
  await chosen.install({ ...cloud, storage: 'r2' })
  assert.ok(requests.some(({ url, method }) => method === 'POST' && url.endsWith('/r2/buckets')))
  const uploaded = commands.find(({ config }) => config?.name === 'blasto-core')
  assert.equal(uploaded.config.vars.OBJECT_STORAGE_BACKEND, 'r2')
  assert.deepEqual(uploaded.config.r2_buckets, [{ binding: 'R2_BUCKET', bucket_name: 'blasto-objects' }])

  const nodes = (await world()).create()
  await nodes.signIn('en')
  await nodes.install({ ...cloud, storage: 'node', fileServers: 2 })
  const names = nodes.store.state.deployed
  assert.ok(names['blasto-file-server'] && names['blasto-file-server-1'] && names['blasto-file-server-2'])
})

test('an older Cloudflare install without a file choice keeps local disk', async () => {
  const { create } = await world()
  const installer = create()
  await installer.signIn('en')
  installer.store.update({ install: cloud, domain: cloud.domain })
  await installer.install(installer.saved)
  assert.equal(installer.saved.storage, 'local')
})

test('a later install cannot change the storage choice', async () => {
  const { create } = await world()
  const first = create()
  await first.signIn('en')
  await first.install(cloud)
  const second = create()
  await second.signIn('en')
  await assert.rejects(second.install({ ...cloud, storage: 'local' }), code('installDifferent'))
  await second.install(second.saved)
})

test('compose and Caddy accept file-server nodes', async () => {
  const dir = tempDir()
  const storage = { storage: 'node', fileServers: 2 }
  const file = JSON.parse(composeFile({ safety: safetySettings(new Store(dir)), grant: await grant(dir), hosts: null,
    urls: publicUrls(null), secret, storage }))
  assert.ok(file.services['file-server-1'])
  assert.match(caddyfile({ hosts: null, email: 'owner@example.com', passwordHash: 'hash', storage }), /reverse_proxy 127.0.0.1:8091 127.0.0.1:8092/)
})

test('the file-server Worker stores an object and the balancer forwards the request', async t => {
  const { default: worker } = await import('../src/engine/workers/file-server.mjs')
  const objects = new Map()
  const env = {
    FILE_SERVER_TOKEN: 'secret',
    R2_BUCKET: {
      put: async (key, body) => objects.set(key, Buffer.from(body)),
      get: async key => objects.has(key) ? { body: objects.get(key) } : null,
      delete: async key => objects.delete(key),
    },
  }
  const headers = { Authorization: 'Bearer secret' }
  assert.equal((await worker.fetch(new Request('https://files/objects/doc-1', { method: 'PUT', headers, body: 'hello' }), env)).status, 201)
  assert.equal(await (await worker.fetch(new Request('https://files/objects/doc-1', { headers }), env)).text(), 'hello')
  const forwarded = []
  const balancer = { FILE_SERVER_1: { fetch: async request => { forwarded.push(request.url); return new Response('from-node') } } }
  assert.equal(await (await worker.fetch(new Request('https://files/objects/doc-1', { headers }), balancer)).text(), 'from-node')
  assert.equal(forwarded.length, 1)
})
