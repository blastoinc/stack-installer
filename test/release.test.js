const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { world, release, owner } = require('./helpers')
const { constants } = require('../src/blasto-runtime')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' }
const server = { target: 'on-premise', domain: null, database: 'mysql' }
const code = expected => error => error.code === expected
const releases = 'https://github.com/blastoinc/stack-installer/releases/download/'
const changed = work => work.some(({ name, args }) => args[0] === 'deploy' || name === 'docker' && args.includes('up'))

/** A world whose release comes from GitHub, as for customers. */
async function customer(options) {
  const place = await world(options)
  place.github.release = await release(place.dir, '1.0.0')
  const make = extra => {
    const installer = place.create({ env: {}, ...extra })
    installer.setOwner(owner)
    return installer
  }
  return { ...place, make, offer: async (version, more) => place.github.release = await release(place.dir, version, more) }
}
const toGithub = ({ requests }) => requests.filter(({ url }) => new URL(url).hostname === 'github.com')

test('an install needs no account, no sign-in at Blasto and no license', async () => {
  for (const choice of [cloud, server]) {
    const place = await customer(), installer = place.make()
    const result = await installer.install(choice)
    assert.deepEqual([result.version, result.email], ['1.0.0', owner])
    // Besides the services that the customer chose and the new apps, only GitHub is asked.
    const hosts = new Set(place.requests.map(({ url }) => new URL(url).hostname))
    for (const host of hosts) assert.match(host, /^(github\.com|api\.cloudflare\.com|localhost|\w+\.example\.com)$/)
    const packages = ['core', 'bots', 'pulse', 'vibe', 'command-center'].map(id => `${releases}stack-v1.0.0/blasto-${id}-1.0.0.tgz`)
    assert.deepEqual(toGithub(place).map(({ url }) => url), [releases + 'stack/release.json', ...choice === cloud ? packages : []])
    assert.equal(installer.store.state.license, undefined)
    assert.deepEqual(Object.keys(installer.store.secrets).filter(name => /licen|invite/i.test(name)), [])
    if (choice === cloud) continue
    const { services } = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8'))
    for (const id of ['core', 'bots', 'pulse', 'vibe', 'command-center'])
      assert.match(services[id].image, new RegExp(`^ghcr\\.io/blastoinc/${id}@sha256:[0-9a-f]{64}$`))
    assert.ok(!place.commands.some(({ args }) => args[0] === 'login'))
  }
})

test('requests for a release say nothing about who asks', async () => {
  const place = await customer()
  await place.make().install(cloud)
  await place.offer('1.1.0')
  await place.create({ env: {} }).checkUpdate()
  await place.create({ env: {} }).update()
  const asked = toGithub(place)
  assert.equal(asked.length, 1 + 5 + 2 + 5)
  for (const { url, method, body, headers = {} } of asked) {
    assert.deepEqual([method, body, new URL(url).search], ['GET', undefined, ''])
    assert.deepEqual(Object.keys(headers).filter(name => name !== 'Accept'), [])
  }
})

test('a manifest that somebody changed is refused before anything is created', async () => {
  const foreign = 'https://evil.example.net/blasto-core.tgz'
  const cases = {
    unsigned: offer => { delete offer.signed },
    version: offer => { offer.version = '1.0.1' },
    statement: offer => { offer.signed.statement = offer.signed.statement.replace(/"core":"[0-9a-f]{64}"/, `"core":"${'0'.repeat(64)}"`) },
    image: offer => { offer.signed.statement = offer.signed.statement.replace('ghcr.io/blastoinc/core', 'ghcr.io/someone/core') },
    signature: offer => { offer.signed.signature = Buffer.alloc(64).toString('base64') },
    empty: offer => { offer.signed = {} },
  }
  for (const choice of [cloud, server]) {
    for (const [name, change] of Object.entries(cases)) {
      const place = await customer()
      change(place.github.release)
      await assert.rejects(place.make().install(choice), code('releaseUnsigned'), name)
      assert.ok(!changed(place.commands), name)
      assert.equal(place.make().saved, null)
    }
    const place = await customer()
    await place.offer('1.0.0', { key: crypto.generateKeyPairSync('ed25519').privateKey })
    await assert.rejects(place.make().install(choice), code('releaseUnsigned'))
    // A build without a key trusts nobody.
    await place.offer('1.0.0')
    await assert.rejects(place.make({ releaseKey: '' }).install(choice), code('releaseUnsigned'))
    assert.ok(!changed(place.commands))
  }
  // Everything outside the signed text is ignored, so an address or a hash next to it leads nowhere.
  const place = await customer()
  const { packages } = place.github.release
  place.github.release = { ...place.github.release, images: { core: 'ghcr.io/someone/core@sha256:' + '0'.repeat(64) },
    packages: Object.fromEntries(Object.entries(packages).map(([id, item]) => [id, { ...item, url: foreign, sha256: '0'.repeat(64) }])) }
  await place.make().install(cloud)
  assert.ok(!place.requests.some(({ url }) => url === foreign))
})

test('another file under the address of a package is not used', async () => {
  const place = await customer()
  const { packages } = place.github.release
  packages.vibe.file = packages.core.file
  await assert.rejects(place.make().install(cloud), code('downloadDamaged'))
  assert.ok(!changed(place.commands))
})

test('an older release that is offered again is refused, a newer one is fine', async () => {
  const place = await customer()
  await place.offer('1.1.0')
  await place.make().install(cloud)
  place.commands.length = 0
  await place.offer('1.0.0')
  const repair = () => { const installer = place.make(); return installer.install(installer.saved) }
  await assert.rejects(repair(), code('releaseOlder'))
  await assert.rejects(place.make().update(), code('updateCurrent'))
  assert.deepEqual(await place.make().checkUpdate(), { installed: '1.1.0', offered: '1.0.0', newer: false })
  assert.ok(!changed(place.commands))
  await place.offer('1.2.0')
  assert.equal((await repair()).version, '1.2.0')
})

test('a repair does not take back an update that another program finished in the meantime', async () => {
  const place = await customer()
  await place.make().install(cloud)
  const installer = place.make(), { release } = installer, { stateFile } = installer.store
  assert.equal(installer.store.state.result.version, '1.0.0')
  // The program in the background finishes its update while this one still reads the old release.
  installer.release = async (...args) => {
    const found = await release.apply(installer, args)
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, result: { ...state.result, version: '1.1.0' } }))
    return found
  }
  place.commands.length = 0
  await assert.rejects(installer.install(installer.saved), code('releaseOlder'))
  assert.ok(!changed(place.commands))
  assert.equal(place.make().result.version, '1.1.0')
})

test('a manifest that cannot be read has its own reason', async () => {
  const at = response => async (input, options) => String(input) === constants().manifestUrl ? response() : place.make().shared.fetch(input, options)
  const place = await customer()
  for (const [response, expected] of [[() => { throw TypeError('fetch failed') }, 'releaseOffline'],
    [() => new Response('Not Found', { status: 404 }), 'releaseUnavailable'], [() => new Response('', { status: 503 }), 'releaseUnavailable'],
    [() => new Response('<html>'), 'releaseUnsigned'], [() => new Response('null'), 'releaseUnsigned']])
    await assert.rejects(place.make({ fetch: at(response) }).install(server), code(expected))
  assert.ok(!changed(place.commands))
})

test('an install needs an owner, and one that has an owner keeps it', async () => {
  const { create } = await world()
  await assert.rejects(create().install(server), code('ownerEmail'))
  const installer = create()
  for (const typed of ['', 'me', 'a@b@example.com', 'a b@example.com', 'a"b@example.com', '{$HOME}@example.com', 'me@example', undefined])
    assert.throws(() => installer.setOwner(typed), code('ownerEmail'), String(typed))
  assert.equal(installer.owner, '')
  installer.setOwner('first@example.com')
  assert.deepEqual(installer.setOwner(' Second+blasto@Example.com '), { email: 'second+blasto@example.com' })
  assert.equal((await installer.install(server)).email, 'second+blasto@example.com')
  assert.deepEqual(create().setOwner('third@example.com'), { email: 'second+blasto@example.com' })
})
