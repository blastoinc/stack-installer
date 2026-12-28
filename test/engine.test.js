const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { world, checklist, json } = require('./helpers')
const { Owners } = require('../src/engine/owners')
const { normalizeDomain } = require('../src/engine')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com' }
const code = expected => error => error.code === expected
const failed = (expected, app) => error => error.code === expected && error.vars.app === app
const appDeploys = commands => commands.filter(({ args, config }) => args[0] === 'deploy' && config.name !== 'blasto-vibe-heartbeat')

test('the owner sign-in check keeps Core authorization parameters in the query', async () => {
  const requests = []
  const owners = new Owners({ fetch: async (url, options) => {
    requests.push(new Request(url, options))
    return json({})
  } })
  const origin = 'https://acme.core.blasto.dev'
  await owners.request(origin, '/authorize?client_id=vibe&state=example')
  await owners.request(origin, '/auth/logout', { body: {} })
  const [authorize, logout] = requests
  assert.equal(authorize.method, 'GET')
  assert.equal(authorize.headers.has('Content-Type'), false)
  assert.equal(new URL(authorize.url).searchParams.get('client_id'), 'vibe')
  assert.equal(logout.headers.get('Content-Type'), 'application/json')
  assert.deepEqual(await logout.json(), {})
})

test('Cloudflare with D1 installs every app without asking anything', async () => {
  const { create, commands, requests, questions, steps } = await world()
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1' })
  assert.deepEqual(questions, [])
  assert.equal(result.urls.core, 'https://core.example.com')
  assert.match(result.password, /^\w{5}(-\w{5}){3}$/)
  assert.deepEqual(steps.slice(-3), ['command-center:done', 'verify:active', 'verify:done'])

  const deploys = commands.filter(({ args }) => args[0] === 'deploy')
  assert.deepEqual(deploys.map(({ config }) => config.name),
    ['blasto-core', 'blasto-admin', 'blasto-bots', 'blasto-pulse', 'blasto-vibe', 'blasto-vibe-heartbeat',
      'blasto-command-center'])
  const [core, admin, bots, pulse, vibe, , command] = deploys
  for (const { config } of [core, bots, pulse, vibe, command]) {
    assert.ok(config.vars.ADMIN_PUBLIC_URL)
    assert.equal(config.vars.LICENSE_TENANT_ID, 'tenant-1')
  }
  assert.equal(bots.config.vars.BLASTO_ADMIN_URL, 'https://admin.blasto.dev')
  assert.equal(admin.config.vars.ADMIN_PUBLIC_URL, 'https://admin.example.com')
  assert.equal(core.config.vars.ADMIN_PUBLIC_URL, 'https://admin.blasto.dev')
  assert.equal(core.config.vars.BLASTO_DATABASE, 'd1')
  assert.equal(core.config.vars.KEPT, 'yes')
  assert.deepEqual(core.config.d1_databases, [{ binding: 'DB', database_name: 'blasto-core', database_id: 'd1-blasto-core' }])
  assert.equal(core.secrets.BLASTO_LICENSE_KEY, 'license-key-value')
  assert.equal(admin.secrets.BLASTO_LICENSE_KEY, undefined)
  assert.equal(core.secrets.CORE_API_TOKEN, deploys[2].secrets.CORE_API_TOKEN)

  // Secrets never appear in process arguments, configuration files or left-over files.
  const secrets = Object.values(installer.store.secrets)
  for (const { args, config } of commands) for (const secret of [...secrets, 'license-key-value', 'cloudflare-token'])
    assert.ok(!JSON.stringify([args, config]).includes(secret))
  assert.deepEqual(fs.readdirSync(installer.store.path('deploy')).filter(name => name.includes('secrets')), [])
  // The --domain flag would replace existing DNS records.
  assert.ok(!commands.some(({ args }) => args.includes('--domain')))
  const records = requests.filter(({ url }) => url.endsWith('/domains/records'))
  assert.equal(records.length, 6)
  assert.ok(records.every(({ body }) => body.override_existing_dns_record === false && body.override_existing_origin === false))
  assert.ok(requests.some(({ url, body }) => url.includes('d1-blasto-website/query') && body.sql.includes('billing_records')))

  const setup = requests.find(({ url }) => url === 'https://core.example.com/auth/setup')
  assert.equal(setup.body.invite_code, core.secrets.BLASTO_INVITE_CODES)
  assert.equal(setup.body.setup_token, core.secrets.CORE_API_TOKEN)
  assert.equal(setup.headers.Origin, 'https://core.example.com')
})

test('Bots and Pulse are linked to Core and Vibe', async () => {
  const { create, commands, requests } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'd1' })
  const deploys = appDeploys(commands)
  for (const name of ['blasto-bots', 'blasto-pulse']) {
    const { config, secrets } = deploys.find(({ config }) => config.name === name)
    assert.equal(config.vars.CORE_URL, 'https://core.example.com')
    assert.equal(config.vars.VIBE_URL, 'https://vibe.example.com')
    assert.equal(secrets.CORE_API_TOKEN, installer.store.secrets.coreToken)
  }
  const saved = requests.filter(({ url }) => url.endsWith('/api/settings'))
  assert.deepEqual(saved.map(({ method, url }) => [method, url]),
    [['PUT', 'https://bots.example.com/api/settings'], ['PATCH', 'https://pulse.example.com/api/settings']])
  for (const { body } of saved)
    assert.deepEqual(body, { core_url: 'https://core.example.com', core_token: 'core-user-token', vibe_url: 'https://vibe.example.com' })
  assert.equal(requests.filter(({ url }) => url.endsWith('/api/auth/token')).length, 1)
})

test('every app gets the addresses of the other apps, and Vibe gets the Core address', async () => {
  const { create, commands } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'd1' })
  const deploys = appDeploys(commands)
  const links = {
    COMMAND_CENTER_URL: 'https://command.example.com', CORE_URL: 'https://core.example.com', VIBE_URL: 'https://vibe.example.com',
    PULSE_URL: 'https://pulse.example.com', BOTS_URL: 'https://bots.example.com',
  }
  for (const name of ['blasto-core', 'blasto-admin', 'blasto-bots', 'blasto-pulse', 'blasto-vibe', 'blasto-command-center']) {
    const { config } = deploys.find(({ config }) => config.name === name)
    for (const [key, value] of Object.entries(links)) assert.equal(config.vars[key], value, name + ' ' + key)
  }
  const vibe = deploys.find(({ config }) => config.name === 'blasto-vibe')
  for (const [key, value] of Object.entries(links)) assert.equal(vibe.config.vars[key.replace('_URL', '_PUBLIC_URL')], value)
  assert.equal(vibe.config.vars.ADMIN_PUBLIC_URL, 'https://admin.example.com')
  assert.equal(vibe.config.vars.BLASTO_ADMIN_URL, 'https://admin.blasto.dev')
  assert.equal(deploys.find(({ config }) => config.name === 'blasto-bots').config.vars.PUBLIC_URL, links.BOTS_URL)
  assert.equal(deploys.find(({ config }) => config.name === 'blasto-command-center').secrets.CORE_API_TOKEN, undefined)
})

test('Vibe gets heartbeats from a scheduled Worker and the first ones from the installer', async () => {
  const { create, commands, requests } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'd1' })
  const find = name => commands.find(({ config }) => config?.name === name)
  const worker = find('blasto-vibe-heartbeat'), vibe = find('blasto-vibe')
  assert.deepEqual(worker.config.triggers, { crons: ['* * * * *'] })
  assert.deepEqual(worker.config.services, [{ binding: 'VIBE', service: 'blasto-vibe' }])
  assert.deepEqual(worker.config.vars, { VIBE_URL: 'https://vibe.example.com' })
  assert.deepEqual(Object.keys(worker.secrets), ['VIBE_WORKER_TOKEN', 'VIBE_CORE_TOKEN', 'VIBE_BOTS_TOKEN'])
  assert.equal(new Set(Object.values(worker.secrets)).size, 3)
  for (const [name, value] of Object.entries(worker.secrets)) assert.equal(vibe.secrets[name], value)
  assert.equal(vibe.secrets.CORE_API_TOKEN, find('blasto-core').secrets.CORE_API_TOKEN)
  assert.equal(worker.secrets.VIBE_CORE_TOKEN, vibe.secrets.CORE_API_TOKEN)
  assert.equal(vibe.config.vars.CORE_API_TOKEN, undefined)
  assert.match(fs.readFileSync(worker.config.main, 'utf8'), /setup\/heartbeat/)
  const beats = requests.filter(({ url }) => url === 'https://vibe.example.com/api/setup/heartbeat')
  assert.deepEqual(beats.map(({ body, headers }) => [body.service, headers.Authorization]),
    ['worker', 'core', 'bots'].map(service => [service, 'Bearer ' + worker.secrets[`VIBE_${service.toUpperCase()}_TOKEN`]]))
})

const ssoIds = ['admin', 'bots', 'pulse', 'vibe', 'command-center']
const ownerApps = {
  core: { role: 'owner' }, admin: { role: 'admin' }, bots: { role: 'admin' }, pulse: { role: 'admin' }, vibe: { role: 'admin' },
  command_center: { role: 'owner', scopes: { tenant_id: 'tenant-1' } },
}
// Written out in full, because the installed apps depend on these exact values.
const loopback = 'http://127.0.0.1:*/auth/callback'
const native = [
  ['vibe-desktop', 'vibe', 'Blasto Vibe Desktop', [loopback, 'blasto-vibe://auth/callback'], []],
  ['vibe-mobile', 'vibe', 'Blasto Vibe Mobile', ['blasto-vibe://auth/callback'], ['blasto-vibe://auth/callback']],
  ['bots-desktop', 'bots', 'Blasto Bots Desktop', [loopback, 'blasto-bots://auth/callback'], []],
  ['bots-mobile', 'bots', 'Blasto Bots Mobile', ['blasto-bots://auth/callback'], ['blasto-bots://auth/callback']],
  ['pulse-desktop', 'pulse', 'Blasto Pulse Desktop', [loopback, 'blasto-pulse://auth/callback'], []],
  ['pulse-mobile', 'pulse', 'Blasto Pulse Mobile', ['blasto-pulse://auth/callback'], ['blasto-pulse://auth/callback']],
  ['command-center-desktop', 'command_center', 'Command Center Desktop', [loopback], []],
  ['command-center-mobile', 'command_center', 'Command Center Mobile',
    ['blasto-command-center://auth/callback'], ['blasto-command-center://auth/callback']],
].map(([client_id, app, name, redirect_uris, post_logout_redirect_uris]) =>
  ({ client_id, app, name, public: true, redirect_uris, post_logout_redirect_uris }))
const nativeIds = native.map(({ client_id }) => client_id)
const onPremise = { target: 'on-premise', domain: null, database: 'mysql' }

test('Core knows every app as a client, and every app signs in through Core', async () => {
  const { create, commands, requests, core } = await world()
  const installer = create()
  await installer.signIn('en')
  const { urls } = await installer.install({ ...cloud, database: 'd1' })
  assert.deepEqual([...core.clients.keys()], [...ssoIds, ...nativeIds])
  const deploys = appDeploys(commands)
  for (const id of ssoIds) {
    const { config, secrets } = deploys.find(({ config }) => config.name === 'blasto-' + id)
    const { client_secret, ...client } = core.clients.get(id)
    assert.deepEqual(client, { client_id: id, app: id === 'command-center' ? 'command_center' : id, name: client.name, public: false,
      redirect_uris: [urls[id] + '/api/auth/sso/callback'], post_logout_redirect_uris: [urls[id] + '/'],
      backchannel_logout_uri: urls[id] + '/api/auth/sso/backchannel-logout' })
    assert.equal(config.vars.CORE_SSO_URL, 'https://core.example.com')
    assert.equal(config.vars.CORE_SSO_CLIENT_ID, id)
    assert.equal(config.vars.CORE_SSO_CLIENT_SECRET, undefined)
    assert.equal(secrets.CORE_SSO_CLIENT_SECRET, client_secret)
    assert.deepEqual(config.services, [{ binding: 'CORE', service: 'blasto-core' }])
    assert.equal(config.d1_databases[0].binding, 'DB')
  }
  const own = deploys.find(({ config }) => config.name === 'blasto-core')
  assert.equal(own.config.services, undefined)
  assert.equal(own.config.vars.CORE_SSO_URL, undefined)
  const secrets = ssoIds.map(id => core.clients.get(id).client_secret)
  assert.equal(new Set(secrets).size, 5)
  for (const secret of secrets) {
    assert.match(secret, /^\w{32,200}$/)
    installer.log('client ' + secret)
    assert.ok(!fs.readFileSync(installer.logFile, 'utf8').includes(secret))
    assert.ok(!JSON.stringify([installer.store.state, commands.map(({ args, config }) => [args, config])]).includes(secret))
  }

  // Only Core has an account.
  assert.deepEqual(requests.filter(({ url }) => /\/(setup|signup|invites)$/.test(url)).map(({ url }) => url), ['https://core.example.com/auth/setup'])
  assert.deepEqual(core.owner, { email: 'owner@example.com', password: installer.result.password })
  assert.deepEqual(core.profile, { id: 'owner', email: 'owner@example.com', display_name: 'owner', apps: ownerApps })
  const profile = requests.filter(({ url }) => url.endsWith('/api/users/owner'))
  assert.deepEqual(profile.map(({ method }) => method), ['GET', 'PATCH', 'GET'])
  assert.ok(requests.indexOf(profile[0]) > requests.findIndex(({ url }) => url.endsWith('/auth/setup')))
  assert.ok(requests.indexOf(profile[1]) < requests.findIndex(({ url }) => url.includes('/authorize?')))
  assert.ok(core.logouts > 0)
})

test('readiness retries temporary outages and stops immediately on a license refusal', async () => {
  for (const [statuses, problem] of [[[503, 200], null], [[503, 503], 'serviceUnavailable'], [[402], 'licenseRefused']]) {
    let calls = 0
    const owners = new Owners({ attempts: 2, sleep: async () => {}, fetch: async () => json({}, statuses[calls++]) })
    const ready = owners.waitFor('https://core.example.com', 'core')
    if (problem) await assert.rejects(ready, code(problem))
    else assert.equal((await ready).status, 200)
    assert.equal(calls, statuses.length)
  }
})

test('Core setup reports a refusal separately from temporary unavailability', async () => {
  for (const [status, problem] of [[402, 'licenseRefused'], [503, 'serviceUnavailable']]) {
    const { create } = await world({ answer: ({ url }) => url.pathname === '/auth/setup' ? json({}, status) : undefined })
    const installer = create()
    await installer.signIn('en')
    await assert.rejects(installer.install(onPremise), code(problem))
  }
})

test('an interrupted owner update resumes without another claim, even without a license tenant', async () => {
  let interrupted = true
  const { create, requests, core } = await world({ answer: ({ url, method }) =>
    interrupted && url.pathname === '/api/users/owner' && method === 'PATCH' ? json({}, 500) : undefined })
  for (const retry of [false, true]) {
    const installer = create()
    const account = await installer.signIn('en')
    account.display_name = '  Avery Example  '
    delete installer.account.grant.license.tenant_id
    if (retry) await installer.install(installer.saved)
    else await assert.rejects(installer.install(onPremise), failed('ownerFailed', 'core'))
    interrupted = false
  }
  assert.equal(requests.filter(({ url }) => url.endsWith('/auth/setup')).length, 1)
  assert.deepEqual(core.profile, { id: 'owner', email: 'owner@example.com', display_name: 'Avery Example',
    apps: { ...ownerApps, command_center: { role: 'owner' } } })
})

test('a repair fills only the missing profile fields and leaves permissions alone', async () => {
  const { create, core, requests } = await world()
  const installer = create()
  core.profile = { id: 'owner', display_name: 'Customer name', apps: structuredClone(ownerApps) }
  await installer.signIn('en')
  await installer.install(onPremise)
  const patch = () => requests.findLast(({ method, url }) => method === 'PATCH' && url.endsWith('/api/users/owner')).body
  assert.deepEqual(patch(), { email: 'owner@example.com' })
  core.profile.email = 'another@example.org'
  core.profile.display_name = null
  const again = create()
  await again.signIn('en')
  await again.install(again.saved)
  assert.deepEqual(patch(), { display_name: 'another' })
  assert.equal(core.profile.email, 'another@example.org')
})

test('the final check catches a Core user missing the email even after a successful PATCH', async () => {
  const { create, steps } = await world({ answer: ({ url, method }) =>
    method === 'PATCH' && url.pathname === '/api/users/owner' ? json({}) : undefined })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install(onPremise), failed('verifyFailed', 'core'))
  assert.equal(steps.at(-1), 'verify:active')
  assert.equal(installer.result, null)
})

test('a repair keeps the clients, their secrets and addresses that the customer added', async () => {
  const { create, commands, core, requests } = await world()
  const first = create()
  await first.signIn('en')
  await first.install({ ...cloud, database: 'd1' })
  const before = structuredClone([...core.clients])
  const again = create()
  await again.signIn('en')
  await again.install(again.saved)
  assert.deepEqual([...core.clients], before)
  const patches = () => requests.filter(({ url, method }) => url.endsWith('/api/users/owner') && method === 'PATCH')
  assert.equal(patches().length, 1)

  const bots = core.clients.get('bots')
  bots.name = 'Our bots'
  bots.backchannel_logout_uri = 'https://bots.example.net/logout'
  bots.redirect_uris.push('https://bots.example.net/api/auth/sso/callback')
  core.clients.set('own-tool', { client_id: 'own-tool', redirect_uris: ['https://tool.example.net/'] })
  const custom = { ...ownerApps, admin: { role: 'operator' }, bots: { role: 'none', deny: ['bots:manage'] },
    other: { role: 'staff', allow: ['custom:read'] },
    command_center: { role: 'owner', scopes: { tenant_id: 'tenant-1', site: 'one' } } }
  core.profile = { id: 'owner', display_name: 'Our owner', email: 'personal@example.net', apps: structuredClone(custom) }
  core.profile.apps.command_center.scopes.tenant_id = 'default'
  delete core.profile.apps.pulse
  const third = create()
  await third.signIn('en')
  await third.install(third.saved)
  assert.equal(core.clients.size, ssoIds.length + nativeIds.length + 1)
  assert.equal(core.clients.get('bots').name, 'Our bots')
  assert.equal(core.clients.get('bots').backchannel_logout_uri, 'https://bots.example.net/logout')
  assert.deepEqual(core.clients.get('bots').redirect_uris,
    ['https://bots.example.com/api/auth/sso/callback', 'https://bots.example.net/api/auth/sso/callback'])
  assert.deepEqual(patches().at(-1).body, { apps: custom })
  assert.deepEqual(core.profile, { id: 'owner', display_name: 'Our owner', email: 'personal@example.net', apps: custom })
  assert.ok(!requests.some(({ url }) => url.includes('/api/mfa/')))
  const uploads = appDeploys(commands).filter(({ config }) => config.name === 'blasto-bots')
  assert.equal(uploads.length, 3)
  assert.equal(new Set(uploads.map(({ secrets }) => secrets.CORE_SSO_CLIENT_SECRET)).size, 1)
})

test('the desktop and mobile apps are public clients without a secret on both targets', async () => {
  for (const choice of [{ ...cloud, database: 'd1' }, onPremise]) {
    // A newer Core has these clients before the installer sends them.
    for (const builtin of [[], structuredClone(native)]) {
      const { create, requests, core } = await world({ builtin })
      const installer = create()
      await installer.signIn('en')
      await installer.install(choice)
      assert.deepEqual(nativeIds.map(id => core.clients.get(id)), native)
      const sent = requests.filter(({ method, url, body }) =>
        method === 'POST' && url.endsWith('/api/admin/sso/clients') && nativeIds.includes(body.client_id))
      assert.deepEqual(sent.map(({ body }) => body), native)
      assert.deepEqual(Object.keys(installer.store.secrets).filter(name => /desktop|mobile/.test(name)), [])
    }
  }
})


test('a repair adds missing desktop and mobile apps and keeps what the customer changed', async () => {
  for (const choice of [{ ...cloud, database: 'd1' }, onPremise]) {
    const { create, core } = await world()
    const first = create()
    await first.signIn('en')
    await first.install(choice)
    // An install by an earlier version has only the web clients.
    core.clients.delete('pulse-mobile')
    const desktop = core.clients.get('vibe-desktop'), mobile = core.clients.get('bots-mobile')
    desktop.name = 'Our Vibe'
    desktop.redirect_uris = [...desktop.redirect_uris, 'http://localhost:*/auth/callback']
    mobile.post_logout_redirect_uris = [...mobile.post_logout_redirect_uris, 'https://bots.example.net/']
    const expected = native.map(client => structuredClone(core.clients.get(client.client_id) ?? client))
    const again = create()
    await again.signIn('en')
    await again.install(again.saved)
    assert.deepEqual(nativeIds.map(id => core.clients.get(id)), expected)
  }
})

test('the final check stops when Core does not list a desktop or mobile app as a public client', async () => {
  const lists = [
    [],
    native.filter(({ client_id }) => client_id !== 'command-center-mobile'),
    native.map(client => client.client_id === 'vibe-desktop' ? { ...client, public: false } : client),
  ]
  for (const choice of [{ ...cloud, database: 'd1' }, onPremise]) for (const clients of lists) {
    const { create, steps } = await world({ answer: ({ url, method }) =>
      method === 'GET' && url.pathname === '/api/admin/sso/clients' ? json({ clients }) : undefined })
    const installer = create()
    await installer.signIn('en')
    await assert.rejects(installer.install(choice), failed('ssoFailed', 'core'))
    assert.ok(steps.includes('verify:active'))
    assert.equal(installer.result, null)
  }
})

test('the sign-in Worker of earlier versions is removed, but only if this installer created it', async () => {
  const name = 'blasto-command-center-identity'
  const old = { id: 'route-1', pattern: 'command.example.com/api/auth/*', script: name }
  const other = { id: 'route-2', pattern: 'shop.example.com/*', script: 'shop' }
  for (const created of [true, false]) {
    const { create, commands, requests, routes, deployed } = await world({ routes: [old, other] })
    deployed.push(name)
    const installer = create()
    if (created) installer.store.update({ deployed: { [name]: true } })
    await installer.signIn('en')
    await installer.install({ ...cloud, database: 'd1' })
    assert.ok(!commands.some(({ config }) => config?.name === name))
    assert.deepEqual(routes, created ? [other] : [old, other])
    assert.equal(deployed.includes(name), !created)
    assert.equal(requests.filter(({ method }) => method === 'DELETE').length, created ? 2 : 0)
    assert.equal(installer.store.state.deployed[name], undefined)
  }
})

test('the install stops when an app or Core does not use the shared sign-in', async () => {
  const at = (address, response) => ({ url }) => url.origin + url.pathname === address ? response(url) : undefined
  const login = query => () => new Response(null, { status: 302, headers: { location: 'https://core.example.com/authorize?' + new URLSearchParams(query) } })
  const callback = 'https://bots.example.com/api/auth/sso/callback'
  const cases = [
    ['core', at('https://core.example.com/.well-known/openid-configuration', () => json({ issuer: 'https://other.example.com' }))],
    ['core', at('https://core.example.com/api/admin/sso/clients', () => json({}, 403))],
    ['admin', at('https://admin.example.com/api/auth/session', () => json({ sso_enabled: false }))],
    ['pulse', at('https://pulse.example.com/api/auth/session', () => json({ sso_enabled: true, sso_login_url: '/login' }))],
    ['bots', at('https://bots.example.com/api/auth/sso/login', login({ client_id: 'pulse', redirect_uri: callback }))],
    ['bots', at('https://bots.example.com/api/auth/sso/login', login({ client_id: 'bots', redirect_uri: 'https://bots.example.net/' }))],
    ['bots', at('https://bots.example.com/api/auth/sso/login', () => json({}, 500))],
    ['vibe', at('https://vibe.example.com/api/auth/sso/callback', () => json({}, 400))],
    // Core shows its sign-in page instead of continuing.
    ['admin', at('https://core.example.com/authorize', () => new Response('Sign in'))],
  ]
  for (const [app, answer] of cases) {
    const installer = (await world({ answer })).create()
    await installer.signIn('en')
    await assert.rejects(installer.install({ ...cloud, database: 'd1' }), failed('ssoFailed', app))
    assert.equal(installer.result, null)
  }
})

test('every D1 database is checked, Command Center after its first page', async () => {
  const { create, requests } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'd1' })
  const checked = requests.filter(({ url, body }) => url.endsWith('/query') && body.sql.startsWith('SELECT'))
  assert.deepEqual(checked.map(({ url }) => url.split('/').at(-2).replace('d1-blasto-', '')),
    ['website', 'core', 'admin', 'bots', 'pulse', 'vibe', 'command-center'])
  const home = requests.findIndex(({ url, headers }) => url === 'https://command.example.com/api/home' && headers.Cookie)
  assert.ok(home > 0 && home < requests.indexOf(checked.at(-1)))

  for (const app of ['core', 'command-center']) {
    const incomplete = (await world({ tables: (id, names) => id === app ? names.slice(1) : names })).create()
    await incomplete.signIn('en')
    await assert.rejects(incomplete.install({ ...cloud, database: 'd1' }), failed('databaseIncomplete', app))
    assert.equal(incomplete.result, null)
  }
})

test('the install is only done when every app passes the final check', async () => {
  const at = (host, path, response) => ({ url }) => url.host === host && url.pathname === path ? response() : undefined
  const open = id => () => {
    const { steps } = checklist({ host: 'vibe.example.com' })
    return json({ steps: steps.map(step => step.id === id ? { ...step, status: 'pending' } : step) })
  }
  const walkthrough = '/api/setup/walkthrough'
  const cases = {
    admin: at('admin.example.com', '/api/health', () => json({ safe_mode: true })),
    core: at('core.example.com', walkthrough, open('storage')),
    bots: at('bots.example.com', walkthrough, open('services')),
    pulse: at('pulse.example.com', walkthrough, () => json({ checklist: { owner: true, core: true, vibe: false } })),
    vibe: at('vibe.example.com', walkthrough, open('worker')),
    'command-center': at('command.example.com', '/api/health', () => json({}, 500)),
  }
  for (const [app, answer] of Object.entries(cases)) {
    let broken = true
    const { create, steps } = await world({ answer: request => broken ? answer(request) : undefined })
    const installer = create()
    await installer.signIn('en')
    await assert.rejects(installer.install({ ...cloud, database: 'd1' }), failed('verifyFailed', app))
    assert.equal(installer.result, null)
    assert.equal(steps.at(-1), 'verify:active')
    // Another try continues and finishes once the app is ready.
    broken = false
    const again = create()
    await again.signIn('en')
    assert.equal((await again.install(again.saved)).urls.core, 'https://core.example.com')
  }
})

test('a password changed in Core fails the final check without repeated attempts', async () => {
  const { create, core, requests } = await world()
  const first = create()
  await first.signIn('en')
  await first.install({ ...cloud, database: 'd1' })
  core.owner.password = 'changed by the customer'
  const count = requests.length
  const again = create()
  await again.signIn('en')
  await assert.rejects(again.install(again.saved), failed('verifyFailed', 'core'))
  assert.equal(requests.slice(count).filter(({ url }) => url.endsWith('/auth/login')).length, 1)
})

test('an owner that a stopped install already created is accepted, a foreign one is not', async () => {
  for (const [password, expected] of [[null, undefined], ['someone else', 'ownerFailed']]) {
    const { create, core } = await world()
    const installer = create()
    await installer.signIn('en')
    core.owner = { email: 'owner@example.com', password: password ?? installer.store.secret('password') }
    const outcome = await installer.install({ ...cloud, database: 'd1' }).then(() => undefined, error => error.code)
    assert.equal(outcome, expected)
  }
})

test('Hyperdrive with MySQL shows the price, shares one database and keeps its password private', async () => {
  const { create, commands, requests, questions, queries } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'mysql' })
  assert.deepEqual(questions, [['databaseCost', { price: '$39' }]])
  const created = requests.find(({ url }) => url.endsWith('/hyperdrive/configs'))
  assert.deepEqual(created.body.caching, { disabled: true })
  assert.equal(created.body.origin.password, 'database-password')
  assert.match(queries[0][1], /billing_records/)
  const create1 = commands.find(({ args }) => args[0] === 'database' && args[1] === 'create')
  assert.equal(JSON.parse(create1.input).signature, 'signed-proof')
  assert.ok(!commands.some(({ args }) => /database-password|signed-proof/.test(args.join(' '))))
  const deploys = appDeploys(commands)
  assert.equal(deploys.length, 6)
  assert.ok(deploys.every(({ config }) => !config.d1_databases && config.hyperdrive[0].id === 'hyperdrive-id'))
  assert.equal(deploys[0].config.vars.BLASTO_DATABASE, 'hyperdrive_mysql')
})

test('declining the price creates nothing and leaves the choices open', async () => {
  const { create, commands } = await world({ accept: false })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install({ ...cloud, database: 'mysql' }), code('databaseDeclined'))
  assert.equal(installer.saved, null)
  assert.ok(!commands.some(({ args }) => args[1] === 'create' || args[0] === 'deploy'))
})

test('a repeated install reuses the databases, the sign-in and the choices', async () => {
  const { create, requests } = await world()
  const first = create()
  await first.signIn('en')
  const before = await first.install({ ...cloud, database: 'd1' })
  const count = requests.length
  const second = create()
  await second.signIn('en')
  assert.deepEqual(second.saved, { ...cloud, database: 'd1', storage: 'r2', storageDir: null, fileServers: null, connectCore: true, email: { provider: 'later' } })
  await assert.rejects(second.install({ ...cloud, database: 'mysql' }), code('installDifferent'))
  assert.deepEqual(await second.install(second.saved), before)
  const repeated = requests.slice(count)
  assert.ok(!repeated.some(({ url }) => url.endsWith('/d1/database') || /setup$|signup$|invites$|settings$/.test(new URL(url).pathname)))
})

test('existing apps, addresses and foreign domains stop the install', async () => {
  const taken = (await world({ scripts: ['blasto-core'] })).create()
  await taken.signIn('en')
  await assert.rejects(taken.check(cloud), code('appExists'))

  const other = (await world()).create()
  await assert.rejects(other.check({ ...cloud, domain: 'other.org' }), code('domainNotInCloudflare'))

  const { create, commands, requests } = await world({ conflicts: true })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install({ ...cloud, database: 'd1' }), code('addressesTaken'))
  // Core comes first, so it exists before its address is refused.
  assert.deepEqual(commands.filter(({ args }) => args[0] === 'deploy').map(({ config }) => config.name), ['blasto-core'])
  assert.ok(!requests.some(({ url }) => url.endsWith('/domains/records') || url.startsWith('https://core.example.com/')))
})

test('used addresses switch to the prefix, wildcards do not count', async () => {
  const { create } = await world()
  const answers = map => ({ resolve4: async host => map(host) ?? Promise.reject(Error()),
    resolve6: () => Promise.reject(Error()), resolveCname: () => Promise.reject(Error()) })
  const used = create({ resolverFor: async () => answers(host => host === 'admin.example.com' ? ['198.51.100.1'] : undefined) })
  assert.equal((await used.check(cloud)).urls.core, 'https://blasto-core.example.com')
  const wildcard = create({ resolverFor: async () => answers(() => ['198.51.100.1']) })
  assert.equal((await wildcard.check(cloud)).urls.core, 'https://core.example.com')
})

test('on-premise for one computer keeps everything on loopback', async () => {
  const { create, commands, requests, steps, core } = await world()
  const installer = create()
  await installer.signIn('en')
  const { urls, password } = await installer.install({ target: 'on-premise', domain: null, database: 'mysql' })
  assert.equal(urls.core, 'http://localhost:8765')
  const text = fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8')
  const { services } = JSON.parse(text.replaceAll('$$', '$'))
  assert.ok(services.gateway.ports.every(port => port.startsWith('127.0.0.1:')))
  assert.equal(services.mysql.ports, undefined)
  assert.equal(services.pulse.environment.CORE_URL, 'http://localhost:8765')
  assert.equal(services.admin.environment.BLASTO_DATABASE, undefined)
  assert.equal(services.admin.environment.ADMIN_PUBLIC_URL, 'http://localhost:8081')
  for (const id of ['core', 'bots', 'pulse', 'vibe', 'command-center']) {
    assert.ok(services[id].environment.ADMIN_PUBLIC_URL)
    assert.equal(services[id].environment.LICENSE_TENANT_ID, 'tenant-1')
  }
  for (const id of ['bots', 'vibe']) assert.equal(services[id].environment.BLASTO_ADMIN_URL, 'https://admin.blasto.dev')
  assert.equal(services.vibe.environment.VIBE_HOST, '127.0.0.1')
  const caddy = fs.readFileSync(installer.store.path('server', 'Caddyfile'), 'utf8')
  assert.match(caddy, /basic_auth/)
  assert.ok(!caddy.includes(password))
  const login = commands.find(({ name, args }) => name === 'docker' && args[0] === 'login')
  assert.equal(login.input, 'registry-password')
  assert.ok(!commands.some(({ args }) => args.join(' ').includes(password)))
  assert.ok(!requests.some(({ url }) => /\/api\/(auth\/)?(setup|signup)$/.test(url)))
  // The container that sends the heartbeats uses the same three values as Vibe.
  const sidecar = services['vibe-heartbeat']
  assert.equal(sidecar.image, services.vibe.image)
  assert.equal(sidecar.network_mode, 'service:gateway')
  assert.equal(sidecar.environment.VIBE_URL, 'http://127.0.0.1:3000')
  const tokens = ['VIBE_WORKER_TOKEN', 'VIBE_CORE_TOKEN', 'VIBE_BOTS_TOKEN'].map(name => sidecar.environment[name])
  assert.equal(new Set(tokens).size, 3)
  for (const token of tokens) {
    assert.ok(Object.values(services.vibe.environment).includes(token))
    assert.ok(!sidecar.entrypoint.join().includes(token))
  }
  for (const id of ['bots', 'pulse']) assert.equal(services[id].environment.VIBE_URL, 'http://localhost:8085')
  assert.equal(services.vibe.environment.CORE_URL, 'http://localhost:8765')
  assert.equal(services.vibe.environment.CORE_API_TOKEN, services.core.environment.CORE_API_TOKEN)
  assert.equal(services.vibe.environment.VIBE_CORE_TOKEN, services.core.environment.CORE_API_TOKEN)
  assert.equal(sidecar.environment.VIBE_CORE_TOKEN, services.core.environment.CORE_API_TOKEN)
  assert.equal(services['command-center'].environment.CORE_API_TOKEN, undefined)
  assert.equal(services.vibe.environment.PULSE_PUBLIC_URL, urls.pulse)
  assert.equal(services.vibe.environment.COMMAND_CENTER_PUBLIC_URL, urls['command-center'])
  assert.deepEqual(core.profile.apps, ownerApps)
  for (const id of ['core', 'admin', 'bots', 'pulse', 'vibe', 'command-center']) {
    assert.equal(services[id].environment.CORE_URL, 'http://localhost:8765', id)
    assert.equal(services[id].environment.BOTS_URL, 'http://localhost:8082', id)
    assert.equal(services[id].environment.COMMAND_CENTER_URL, 'http://localhost:8084', id)
    assert.equal(services[id].environment.VIBE_URL, urls.vibe, id)
    assert.equal(services[id].environment.PULSE_URL, urls.pulse, id)
  }
  assert.equal(requests.filter(({ url }) => url.endsWith('/api/settings')).length, 2)
  assert.equal(steps.at(-1), 'verify:done')
  // Vibe and Command Center cannot use the shared sign-in here.
  assert.deepEqual([...core.clients.keys()], ['admin', 'bots', 'pulse', ...nativeIds])
  for (const id of ['admin', 'bots', 'pulse']) {
    assert.equal(services[id].environment.CORE_SSO_URL, 'http://localhost:8765')
    assert.equal(services[id].environment.CORE_SSO_CLIENT_ID, id)
    assert.equal(services[id].environment.CORE_SSO_CLIENT_SECRET, core.clients.get(id).client_secret)
  }
  for (const id of ['core', 'vibe', 'command-center'])
    assert.ok(!Object.keys(services[id].environment).some(name => name.startsWith('CORE_SSO_')), id)
  assert.ok(!requests.some(({ url }) => url.startsWith('http://localhost:8084/api/auth')))
  if (process.platform !== 'win32')
    for (const file of ['server/compose.json', 'server/Caddyfile', 'secrets.json'])
      assert.equal(fs.statSync(installer.store.path(file)).mode & 0o777, 0o600)
})

test('on-premise fails the final check when the gateway leaves Vibe open', async () => {
  const { create } = await world({ answer: ({ url }) => url.host === 'localhost:8085' ? json({}) : undefined })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install({ target: 'on-premise', domain: null, database: 'mysql' }), failed('verifyFailed', 'vibe'))
  assert.equal(installer.result, null)
})

test('on-premise with a domain checks DNS first and shares the sign-in with Command Center', async () => {
  const { create, core } = await world()
  const choice = { target: 'on-premise', domain: 'https://Example.com/', database: 'mysql' }
  const lost = create({ resolver: { resolve4: async () => ['198.51.100.7'], resolve6: () => Promise.reject(Error()) } })
  await assert.rejects(lost.check(choice), error => error.code === 'domainNotPointed' && error.vars.address === '203.0.113.9')
  const busy = create({ busy: async port => port === 443 })
  await assert.rejects(busy.check(choice), error => error.code === 'portBusy' && error.vars.port === 443)
  const installer = create()
  await installer.signIn('en')
  await installer.install(choice)
  const file = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8'))
  assert.deepEqual(file.services.gateway.ports, ['80:80', '443:443'])
  assert.ok(file.services.gateway.networks.default.aliases.includes('admin.example.com'))
  assert.deepEqual([...core.clients.keys()], ['admin', 'bots', 'pulse', 'command-center', ...nativeIds])
  assert.equal(file.services['command-center'].environment.CORE_SSO_URL, 'https://core.example.com')
  assert.equal(file.services.vibe.environment.CORE_SSO_URL, undefined)
})

test('on-premise D1 creates a key that can only use D1', async () => {
  const { create, commands } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ target: 'on-premise', domain: null, database: 'd1' })
  const { services } = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8'))
  assert.equal(services.core.environment.D1_DATABASE_ID, 'core-d1')
  assert.equal(services.core.environment.CF_API_TOKEN, 'd1-only-token')
  assert.equal(services.core.environment.MYSQL_URL, undefined)
  assert.equal(services.bots.environment.STORAGE_BACKEND, 'mysql')
  const { args } = commands.find(({ name, args }) => name === 'cf' && args[2] === 'create')
  const [policy] = JSON.parse(args.at(-1))
  assert.deepEqual(policy.permission_groups, [{ id: 'write' }])
  assert.deepEqual(policy.resources, { 'com.cloudflare.api.account.account-1': '*' })
})

const server = { host: 'db.example.com', port: '3307', database: 'blasto', user: 'app', password: 'p@ss:$w0rd' }
const compose = installer => JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8').replaceAll('$$', '$'))

test('the customer\'s own MySQL server is connected through Hyperdrive without PlanetScale', async () => {
  const { create, commands, requests, questions, queries } = await world()
  const installer = create()
  await installer.signIn('en')
  assert.deepEqual(await installer.connectMysql({ target: 'cloudflare', ...server }),
    { host: 'db.example.com', port: 3307, database: 'blasto', user: 'app', encryption: 'verified' })
  assert.equal(queries[0][0].ssl.verifyIdentity, true)
  assert.equal(queries[0][0].stream, undefined)
  assert.equal(installer.saved, null)
  await installer.install({ ...cloud, database: 'own-mysql' })
  assert.deepEqual(questions, [])
  assert.ok(!commands.some(({ name }) => name === 'pscale'))
  const { body } = requests.find(({ url }) => url.endsWith('/hyperdrive/configs'))
  assert.deepEqual(body.caching, { disabled: true })
  assert.deepEqual(body.origin, { scheme: 'mysql', ...server, port: 3307 })
  assert.match(queries.at(-1)[1], /billing_records/)
  const deploys = appDeploys(commands)
  assert.equal(deploys.length, 6)
  assert.ok(deploys.every(({ config }) => !config.d1_databases && config.hyperdrive[0].id === 'hyperdrive-id'))

  assert.deepEqual(installer.saved.mysql, { host: 'db.example.com', port: 3307, database: 'blasto', user: 'app' })
  assert.ok(!JSON.stringify([installer.saved, installer.store.state, commands]).includes(server.password))
  installer.log(`one ${server.password} two ${encodeURIComponent(server.password)}`)
  assert.equal(fs.readFileSync(installer.logFile, 'utf8').trim().split('\n').at(-1), 'one [hidden] two [hidden]')
})

test('a changed MySQL password updates Hyperdrive, another server is refused', async () => {
  const { create, requests } = await world()
  const first = create()
  await first.signIn('en')
  await first.connectMysql({ target: 'cloudflare', ...server })
  await first.install({ ...cloud, database: 'own-mysql' })
  const second = create()
  await second.signIn('en')
  const count = requests.length
  await second.install(second.saved)
  assert.ok(!requests.slice(count).some(({ url }) => url.includes('/hyperdrive/')))
  await second.connectMysql({ target: 'cloudflare', password: 'new one' })
  await second.install(second.saved)
  const update = requests.find(({ method, url }) => method === 'PUT' && url.endsWith('/hyperdrive/configs/hyperdrive-id'))
  assert.equal(update.body.origin.password, 'new one')
  await assert.rejects(second.connectMysql({ target: 'cloudflare', ...server, host: 'other.example.com' }), code('installDifferent'))
})

test('a server that Cloudflare cannot use leaves the choices open', async () => {
  const { create, commands } = await world({ hyperdriveError: 2011 })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.connectMysql({ target: 'cloudflare', ...server, host: 'db.internal' }), code('mysqlPrivate'))
  await assert.rejects(installer.connectMysql({ target: 'cloudflare', ...server, host: 'localhost' }), code('mysqlPrivate'))
  await installer.connectMysql({ target: 'cloudflare', ...server })
  await assert.rejects(installer.install({ ...cloud, database: 'own-mysql' }), code('mysqlBlocked'))
  assert.equal(installer.saved, null)
  assert.ok(!commands.some(({ args }) => args[0] === 'deploy'))
})

test('on-premise apps connect to the customer\'s own server directly', async () => {
  const { create } = await world()
  const installer = create({ dial: () => { throw Error('not used by the fake driver') } })
  await installer.signIn('en')
  const amazon = { ...server, host: 'blasto.cluster-abc.us-east-1.rds.amazonaws.com' }
  const { encryption } = await installer.connectMysql({ target: 'on-premise', ...amazon })
  assert.equal(encryption, 'verified')
  await installer.install({ target: 'on-premise', domain: null, database: 'own-mysql' })
  const { services, volumes } = compose(installer)
  assert.equal(services.mysql, undefined)
  assert.equal(volumes['mysql-data'], undefined)
  assert.ok(!fs.existsSync(installer.store.path('server', 'init.sql')))
  assert.deepEqual(Object.keys(services.core.depends_on), ['gateway'])
  assert.match(fs.readFileSync(installer.store.path('server', 'mysql-ca.pem'), 'utf8'), /BEGIN CERTIFICATE/)
  const base = `mysql://app:p%40ss%3A%24w0rd@${amazon.host}:3307/blasto?`
  assert.equal(services.core.environment.MYSQL_URL, base + 'ssl_ca=/etc/blasto/mysql-ca.pem')
  assert.equal(services.bots.environment.DATABASE_URL, base + 'ssl=true')
  assert.equal(services.pulse.environment.DATABASE_URL, base + 'sslmode=verify-full')
  assert.equal(JSON.parse(new URL(services.admin.environment.DATABASE_URL).searchParams.get('ssl')).verifyIdentity, true)
  for (const id of ['admin', 'bots', 'pulse', 'vibe', 'command-center'])
    assert.equal(services[id].environment.NODE_EXTRA_CA_CERTS, '/etc/blasto/mysql-ca.pem')
})

test('encryption is only given up on a private network', async () => {
  const { create } = await world({ mysql: ({ ssl }) => ssl && ssl.rejectUnauthorized !== false && { code: 'HANDSHAKE_SSL_ERROR' } })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.connectMysql({ target: 'on-premise', ...server }), code('mysqlCertificate'))
  assert.equal((await installer.connectMysql({ target: 'cloudflare', ...server })).encryption, 'encrypted')
  await assert.rejects(installer.connectMysql({ target: 'on-premise', ...server, host: '203.0.113.20' }), code('mysqlCertificate'))
  assert.equal((await installer.connectMysql({ target: 'on-premise', ...server, host: 'db.internal' })).encryption, 'plain')
  assert.equal((await installer.connectMysql({ target: 'on-premise', ...server, host: 'localhost' })).encryption, 'plain')
  await installer.install({ target: 'on-premise', domain: null, database: 'own-mysql' })
  assert.equal(installer.saved.mysql.host, 'localhost')
  const { services } = compose(installer)
  assert.deepEqual(services.gateway.extra_hosts, ['host.docker.internal:host-gateway'])
  assert.equal(services.bots.environment.DATABASE_URL, 'mysql://app:p%40ss%3A%24w0rd@host.docker.internal:3307/blasto?ssl=false')
})

test('problems with the customer\'s own server have clear reasons', async () => {
  const fails = async (problem, details = {}, target = 'cloudflare') => {
    const installer = (await world({ mysql: () => problem })).create()
    return installer.connectMysql({ target, ...server, ...details }).then(() => 'works', error => error.code)
  }
  assert.equal(await fails(), 'works')
  assert.equal(await fails({ code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 }), 'mysqlLogin')
  assert.equal(await fails({ code: 'ER_BAD_DB_ERROR', errno: 1049 }), 'mysqlDatabase')
  assert.equal(await fails({ code: 'HANDSHAKE_NO_SSL_SUPPORT' }), 'mysqlNoEncryption')
  assert.equal(await fails({ code: 'ECONNREFUSED' }), 'mysqlUnreachable')
  assert.equal(await fails({ code: 'PROTOCOL_CONNECTION_LOST' }, {}, 'on-premise'), 'mysqlUnreachableDocker')
  assert.equal(await fails({ code: 'ER_CON_COUNT_ERROR', errno: 1040 }), 'mysqlRefused')
  for (const details of [{ host: '' }, { host: 'mysql://db.example.com' }, { host: 'db.example.com:3306' }, { port: '99999' },
    { database: 'a/b' }, { user: '' }]) assert.equal(await fails(undefined, details), 'mysqlDetails')
  for (const password of ['', 'contraseña']) assert.equal(await fails(undefined, { password }), 'mysqlPassword')

  const answers = reply => ({ connect: async () => ({ end: async () => {}, query: async sql => reply(sql) }) })
  const { create } = await world()
  const old = create(answers(() => [[{ version: '5.7.44' }]]))
  await assert.rejects(old.connectMysql({ target: 'cloudflare', ...server }), code('mysqlVersion'))
  const reader = create(answers(sql => { if (sql.startsWith('CREATE')) throw Error('read only'); return [[{ version: '8.0.36' }]] }))
  await assert.rejects(reader.connectMysql({ target: 'cloudflare', ...server }), code('mysqlPermission'))
  await assert.rejects(reader.install({ ...cloud, database: 'own-mysql' }), code('mysqlDetails'))
})

test('a damaged download is refused', async () => {
  const { create, grantFile, commands } = await world()
  const grant = JSON.parse(fs.readFileSync(grantFile, 'utf8'))
  grant.release.packages.core.sha256 = '0'.repeat(64)
  fs.writeFileSync(grantFile, JSON.stringify(grant))
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install({ ...cloud, database: 'd1' }), code('downloadDamaged'))
  assert.ok(!commands.some(({ args }) => args[0] === 'deploy'))
})

test('only Core receives optional AI keys, with no public values or changes to MFA', async () => {
  const keys = { XAI_API_KEY: 'test-xai', OPENAI_API_KEY: 'test-openai', ANTHROPIC_API_KEY: 'test-anthropic' }
  for (const choice of [onPremise, { ...cloud, database: 'd1' }]) {
    for (const supplied of [keys, { XAI_API_KEY: '  ' }]) {
      const { create, grantFile, commands, requests } = await world()
      const installer = create({ env: { BLASTO_STACK_GRANT: grantFile, ...supplied, OTHER_API_KEY: 'unrelated' } })
      await installer.signIn('en')
      await installer.install(choice)
      const apps = choice.target === 'cloudflare'
        ? commands.filter(({ config }) => config).map(({ config, secrets }) => [config.name.slice(7), secrets])
        : Object.entries(compose(installer).services).map(([id, service]) => [id, service.environment ?? {}])
      assert.ok(apps.some(([id]) => id === 'core'))
      for (const [id, settings] of apps) {
        for (const name of Object.keys(keys)) assert.equal(settings[name], supplied === keys && id === 'core' ? keys[name] : undefined)
        assert.equal(settings.OTHER_API_KEY, undefined)
        assert.ok(!Object.keys(settings).some(name => name.includes('MFA')))
      }
      assert.ok(!requests.some(({ url }) => url.includes('/api/mfa/')))
      if (supplied === keys) installer.log(Object.values(keys).join(' '))
      const exposed = JSON.stringify([installer.store.state, installer.result, commands.map(({ config, args }) => [config, args])])
      for (const value of Object.values(keys)) assert.ok(!exposed.includes(value))
      if (supplied === keys) assert.equal(fs.readFileSync(installer.logFile, 'utf8').trim(), '[hidden] [hidden] [hidden]')
    }
  }
})

test('on-premise Cloudflare mail discovers and remembers the sending account without requiring D1', async () => {
  const { create, commands } = await world()
  const email = { provider: 'cloudflare', from: 'hello@example.net', emailSecret: 'sending-secret' }
  for (const repair of [false, true]) {
    const installer = create()
    await installer.signIn('en')
    await installer.install(repair ? installer.saved : { ...onPremise, email })
    for (const id of ['core', 'vibe']) {
      const env = compose(installer).services[id].environment
      assert.equal(env.CLOUDFLARE_ACCOUNT_ID, 'account-1')
      assert.equal(env.CLOUDFLARE_EMAIL_API_TOKEN, email.emailSecret)
      assert.equal(env.EMAIL_REPLY_TO, email.from)
    }
    assert.ok(!JSON.stringify(installer.store.state).includes(email.emailSecret))
  }
  assert.equal(commands.filter(({ name, args }) => name === 'wrangler' && args[0] === 'whoami').length, 1)
})

test('email delivery can wait, and a later choice is kept without showing secrets', async () => {
  const { create, commands } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'd1' })
  assert.deepEqual(installer.saved.email, { provider: 'later' })
  const later = commands.find(({ config }) => config?.name === 'blasto-core')
  assert.equal(later.config.send_email, undefined)
  assert.equal(later.config.vars.EMAIL_PROVIDER, undefined)

  const next = create()
  await next.signIn('en')
  next.connectEmail({ provider: 'cloudflare', from: 'noreply@example.com', target: 'cloudflare', domain: 'example.com' })
  await next.install({ ...cloud, database: 'd1', email: { provider: 'cloudflare', from: 'noreply@example.com' } })
  const core = [...commands].reverse().find(({ config }) => config?.name === 'blasto-core')
  assert.deepEqual(core.config.send_email, [{ name: 'EMAIL' }])
  assert.equal(core.config.vars.EMAIL_PROVIDER, 'cloudflare')
  assert.equal(core.config.vars.EMAIL_FROM, 'noreply@example.com')
  assert.ok(fs.existsSync(next.store.path('deploy', 'email.env.example')))
  assert.match(fs.readFileSync(next.store.path('deploy', 'email.env.example'), 'utf8'), /EMAIL_PROVIDER=cloudflare/)
})

test('on-premise Gmail keeps the password in secrets and out of the log', async () => {
  const { create } = await world()
  const installer = create()
  await installer.signIn('en')
  installer.connectEmail({ ...onPremise, provider: 'gmail', user: 'mail@example.com', password: 'gmail-app-password',
    from: 'noreply@example.com' })
  await installer.install({ ...onPremise, email: { provider: 'gmail' } })
  const { services } = JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8').replaceAll('$$', '$'))
  assert.equal(services.core.environment.SMTP_HOST, 'smtp.gmail.com')
  assert.equal(services.pulse.environment.SMTP_USER, 'mail@example.com')
  assert.equal(installer.store.secrets.emailPassword, 'gmail-app-password')
  assert.ok(!fs.readFileSync(installer.store.path('state.json'), 'utf8').includes('gmail-app-password'))
  const example = fs.readFileSync(installer.store.path('server', 'email.env.example'), 'utf8')
  assert.match(example, /SMTP_HOST=smtp\.gmail\.com/)
  assert.ok(!example.includes('gmail-app-password'))
  installer.log('mail gmail-app-password')
  assert.equal(fs.readFileSync(installer.logFile, 'utf8').trim().split('\n').at(-1), 'mail [hidden]')
  assert.equal(installer.saved.email.password, undefined)
})

test('Cloudflare is also saved in Core when the customer leaves the choice on', async () => {
  const { create, requests, commands, core } = await world()
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1' })
  assert.equal(result.cloudflareCore.status, 'connected')
  assert.deepEqual(result.cloudflareCore.scopes, ['accounts', 'workers', 'zones', 'd1', 'r2', 'hyperdrive'])
  const posted = requests.filter(({ url, method }) => url === 'https://core.example.com/api/connectors/accounts' && method === 'POST')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].body.provider, 'cloudflare')
  assert.equal(posted[0].body.auth_mode, 'api_key')
  assert.equal(posted[0].body.credentials.api_key, 'core-cloudflare-token')
  assert.equal(posted[0].body.account_id, undefined)
  assert.equal(posted[0].headers.Authorization, 'Bearer ' + installer.store.secrets.coreToken)
  assert.equal(core.connectors.length, 1)
  assert.equal(core.connectors[0].status, 'connected')
  const coreDeploy = commands.find(({ config }) => config?.name === 'blasto-core')
  assert.equal(coreDeploy.secrets.BLASTO_CONNECTOR_KEY, installer.store.secrets.connectorKey)
  assert.ok(!JSON.stringify([installer.store.state, result]).includes('core-cloudflare-token'))
  assert.ok(!JSON.stringify([installer.store.state, result]).includes('cloudflare-token'))
  if (fs.existsSync(installer.logFile)) {
    const log = fs.readFileSync(installer.logFile, 'utf8')
    assert.ok(!log.includes('core-cloudflare-token'))
    assert.ok(!log.includes('cloudflare-token'))
  }
})

test('a lasting Wrangler API token is saved in Core without minting another', async () => {
  const { create, requests, core } = await world({ wranglerAuth: { type: 'api_token', token: 'lasting-api-token' } })
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1' })
  assert.equal(result.cloudflareCore.status, 'connected')
  assert.equal(core.lastConnector.credentials.api_key, 'lasting-api-token')
  assert.ok(!requests.some(({ url, method }) => url === 'https://api.cloudflare.com/client/v4/user/tokens' && method === 'POST'))
})

test('a Wrangler browser sign-in that cannot mint a token uses the Cloudflare tool instead', async () => {
  const { create, commands, core } = await world({ refuseTokenMint: true })
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1' })
  assert.equal(result.cloudflareCore.status, 'connected')
  assert.equal(core.lastConnector.credentials.api_key, 'core-cloudflare-token')
  assert.ok(commands.some(({ name, args }) => name === 'cf' && args[2] === 'create' && args.includes('Blasto Core')))
})

test('Cloudflare stays disconnected in Core when no lasting token can be created', async () => {
  const { create, core } = await world({ refuseCloudflare: ['/user/tokens'], refuseTokenMint: true, refuseCfMint: true })
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1' })
  assert.equal(result.urls.core, 'https://core.example.com')
  assert.equal(result.cloudflareCore.status, 'failed')
  assert.equal(core.connectors.length, 0)
})

/** Makes the state look like one from when this installer still saved a short-lived sign-in. */
function shortLived(installer) {
  const { cloudflareCoreLasting, ...state } = installer.store.state
  fs.writeFileSync(installer.store.stateFile, JSON.stringify(state))
}

test('repairs never replace a Cloudflare connection that the customer added in Core', async () => {
  // The installer saved none, or the customer deleted the one it saved.
  for (const connectCore of [false, true]) {
    const { create, core } = await world()
    const first = create()
    await first.signIn('en')
    await first.install({ ...cloud, database: 'd1', connectCore })
    shortLived(first)
    const mine = { id: 'mine', provider: 'cloudflare', status: 'connected', scopes: [], credentials: { api_key: 'customer-key' } }
    core.connectors = [structuredClone(mine)]
    for (let repair = 0; repair < 3; repair++) {
      const next = create()
      await next.signIn('en')
      await next.install({ ...next.saved, connectCore: true })
      assert.deepEqual(core.connectors, [mine])
    }
  }
})

test('a repair replaces a short-lived Cloudflare sign-in that this installer saved earlier', async () => {
  const { create, requests, core } = await world()
  const first = create()
  await first.signIn('en')
  await first.install({ ...cloud, database: 'd1' })
  const state = JSON.parse(fs.readFileSync(first.store.stateFile, 'utf8'))
  delete state.cloudflareCoreLasting
  fs.writeFileSync(first.store.stateFile, JSON.stringify(state))
  core.connectors[0].credentials = { api_key: 'expired-oauth' }
  const second = create()
  await second.signIn('en')
  const again = await second.install(second.saved)
  assert.equal(again.cloudflareCore.status, 'connected')
  assert.equal(core.connectors.length, 1)
  assert.equal(core.connectors[0].credentials.api_key, 'core-cloudflare-token')
  assert.equal(requests.filter(({ url, method }) => url.endsWith('/api/connectors/accounts') && method === 'POST').length, 1)
  assert.equal(requests.filter(({ url, method }) => url.includes('/api/connectors/accounts/') && method === 'PATCH').length, 1)
})

test('a 32 character Cloudflare account id is saved with the Core connection', async () => {
  const { create, core } = await world()
  const installer = create()
  await installer.signIn('en')
  const accountId = '0123456789abcdef0123456789abcdef'
  await installer.install({ ...cloud, accountId, database: 'd1' })
  assert.equal(core.lastConnector.account_id, accountId)
})

test('the customer can leave Cloudflare disconnected in Core', async () => {
  const { create, requests, core } = await world()
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1', connectCore: false })
  assert.equal(result.cloudflareCore.status, 'skipped')
  assert.equal(core.connectors.length, 0)
  assert.ok(!requests.some(({ url, method }) => url.endsWith('/api/connectors/accounts') && method === 'POST'))
})

test('a Core connection failure does not stop the install', async () => {
  const { create } = await world({ refuseConnectors: true })
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1' })
  assert.equal(result.urls.core, 'https://core.example.com')
  assert.equal(result.cloudflareCore.status, 'failed')
})

test('partial Cloudflare permissions are recorded and the install still finishes', async () => {
  const { create, core } = await world({ refuseCloudflare: ['/r2/buckets'] })
  const installer = create()
  await installer.signIn('en')
  const result = await installer.install({ ...cloud, database: 'd1', storage: 'local' })
  assert.equal(result.cloudflareCore.status, 'partial')
  assert.ok(!result.cloudflareCore.scopes.includes('r2'))
  assert.deepEqual(core.lastConnector.scopes, result.cloudflareCore.scopes)
  const second = create()
  await second.signIn('en')
  const again = await second.install(second.saved)
  assert.equal(again.cloudflareCore.status, 'partial')
  assert.deepEqual(again.cloudflareCore.scopes, result.cloudflareCore.scopes)
  assert.equal(core.connectors.length, 1)
})

test('a repair keeps an existing Core Cloudflare connection and does not restore one the customer removed', async () => {
  const { create, requests, core } = await world()
  const first = create()
  await first.signIn('en')
  await first.install({ ...cloud, database: 'd1' })
  core.connectors[0].account_label = 'Mine'
  const second = create()
  await second.signIn('en')
  await second.install(second.saved)
  assert.equal(core.connectors.length, 1)
  assert.equal(core.connectors[0].account_label, 'Mine')
  core.connectors = []
  const third = create()
  await third.signIn('en')
  const again = await third.install(third.saved)
  assert.equal(again.cloudflareCore.status, 'skipped')
  assert.equal(core.connectors.length, 0)
  assert.equal(requests.filter(({ url, method }) => url.endsWith('/api/connectors/accounts') && method === 'POST').length, 1)
})

/** Makes the files of an install look like one from before the connector key existed. */
function olderInstall(installer) {
  const { connectorKey, ...secrets } = installer.store.secrets
  assert.ok(connectorKey)
  fs.writeFileSync(installer.store.secretsFile, JSON.stringify(secrets))
}

test('a repair of an older install keeps the key that Core sealed saved sign-ins with', async () => {
  for (const choice of [{ ...cloud, database: 'd1' }, { target: 'on-premise', domain: null, database: 'mysql' }]) {
    const { create, commands } = await world({ coreSecrets: ['CORE_SECRET_KEY'] })
    const first = create()
    await first.signIn('en')
    await first.install(choice)
    assert.notEqual(first.store.secrets.connectorKey, first.store.secrets.coreKey)
    olderInstall(first)
    const second = create()
    await second.signIn('en')
    await second.install(second.saved)
    assert.equal(second.store.secrets.connectorKey, second.store.secrets.coreKey)
    const sent = choice.target === 'cloudflare' ? commands.findLast(({ config }) => config?.name === 'blasto-core').secrets
      : JSON.parse(fs.readFileSync(second.store.path('server', 'compose.json'), 'utf8')).services.core.environment
    assert.equal(sent.BLASTO_CONNECTOR_KEY, sent.CORE_SECRET_KEY)
  }
})

test('a repair never sends the connector key again when the Core Worker has one', async () => {
  for (const change of [() => {}, olderInstall]) {
    const { create, commands } = await world()
    const first = create()
    await first.signIn('en')
    await first.install({ ...cloud, database: 'd1' })
    change(first)
    const saved = JSON.parse(fs.readFileSync(first.store.secretsFile, 'utf8')).connectorKey
    const second = create()
    await second.signIn('en')
    const { cloudflareCore } = await second.install(second.saved)
    assert.equal(cloudflareCore.status, 'connected')
    const uploads = commands.filter(({ config }) => config?.name === 'blasto-core')
    assert.deepEqual(uploads.map(({ secrets }) => 'BLASTO_CONNECTOR_KEY' in secrets), [true, false])
    assert.equal(second.store.secrets.connectorKey, saved)
  }
})

test('domains are accepted the way people type them', () => {
  for (const input of ['example.com', ' Example.COM ', 'https://www.example.com/shop?x=1', 'example.com.'])
    assert.equal(normalizeDomain(input), 'example.com')
  assert.equal(normalizeDomain('münchen.de'), 'xn--mnchen-3ya.de')
  for (const input of ['', 'example', '127.0.0.1', 'a b.com', 'x_y.com'])
    assert.throws(() => normalizeDomain(input), code('domainInvalid'))
})
