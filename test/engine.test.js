const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { world, checklist, json } = require('./helpers')
const { normalizeDomain } = require('../src/engine')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com' }
const code = expected => error => error.code === expected
const failed = (expected, app) => error => error.code === expected && error.vars.app === app
const companions = ['blasto-vibe-heartbeat', 'blasto-command-center-identity']
const appDeploys = commands => commands.filter(({ args, config }) => args[0] === 'deploy' && !companions.includes(config.name))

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
    ['blasto-admin', 'blasto-core', 'blasto-core-safety', 'blasto-bots', 'blasto-pulse', 'blasto-vibe', 'blasto-vibe-heartbeat',
      'blasto-command-center-identity', 'blasto-command-center'])
  const [admin, core] = deploys
  assert.equal(admin.config.vars.ADMIN_PUBLIC_URL, 'https://admin.example.com')
  assert.equal(core.config.vars.ADMIN_PUBLIC_URL, 'https://admin.blasto.dev')
  assert.equal(core.config.vars.BLASTO_DATABASE, 'd1')
  assert.equal(core.config.vars.KEPT, 'yes')
  assert.deepEqual(core.config.d1_databases, [{ binding: 'DB', database_name: 'blasto-core', database_id: 'd1-blasto-core' }])
  assert.equal(core.secrets.BLASTO_LICENSE_KEY, 'license-key-value')
  assert.equal(admin.secrets.BLASTO_LICENSE_KEY, undefined)
  assert.equal(core.secrets.CORE_API_TOKEN, deploys[3].secrets.CORE_API_TOKEN)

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
  assert.equal(setup.body.invite_code, 'INVITE-CODE')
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
  // Vibe would prefer this one over VIBE_CORE_TOKEN.
  assert.equal(vibe.secrets.CORE_API_TOKEN, undefined)
  assert.match(fs.readFileSync(worker.config.main, 'utf8'), /setup\/heartbeat/)
  const beats = requests.filter(({ url }) => url === 'https://vibe.example.com/api/setup/heartbeat')
  assert.deepEqual(beats.map(({ body, headers }) => [body.service, headers.Authorization]),
    ['worker', 'core', 'bots'].map(service => [service, 'Bearer ' + worker.secrets[`VIBE_${service.toUpperCase()}_TOKEN`]]))
})

test('Command Center gets its own sign-in service and an owner', async () => {
  const { create, commands, requests } = await world()
  const installer = create()
  await installer.signIn('en')
  const { password } = await installer.install({ ...cloud, database: 'd1' })
  const find = name => commands.find(({ config }) => config?.name === name)
  assert.deepEqual(find('blasto-command-center').config.services,
    [{ binding: 'CORE', service: 'blasto-core-safety' }, { binding: 'IDENTITY', service: 'blasto-command-center-identity' }])
  const { config, secrets } = find('blasto-command-center-identity')
  assert.deepEqual(config.routes, [{ pattern: 'command.example.com/api/auth/*', zone_id: 'zone-example.com' }])
  assert.deepEqual(config.durable_objects.bindings, [{ name: 'OWNER', class_name: 'IdentityDO' }])
  assert.deepEqual(config.vars, { ADMIN_API_URL: 'https://admin.example.com', LICENSE_TENANT_ID: 'tenant-1' })
  assert.deepEqual(secrets, { BLASTO_INVITE_SERVICE_SECRET: installer.store.secrets.inviteService })
  assert.equal(requests.find(({ url }) => url.endsWith('/api/admin/invites')).body.max_uses, 5)
  const setup = requests.find(({ url }) => url === 'https://command.example.com/api/auth/setup')
  assert.deepEqual(setup.body, { username: 'owner@example.com', email: 'owner@example.com', password, invite_code: 'INVITE-CODE' })
})

test('every D1 database is checked, Command Center after its first page', async () => {
  const { create, requests } = await world()
  const installer = create()
  await installer.signIn('en')
  await installer.install({ ...cloud, database: 'd1' })
  const checked = requests.filter(({ url, body }) => url.endsWith('/query') && body.sql.startsWith('SELECT'))
  assert.deepEqual(checked.map(({ url }) => url.split('/').at(-2).replace('d1-blasto-', '')),
    ['website', 'admin', 'core', 'bots', 'pulse', 'vibe', 'command-center'])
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
    'command-center': at('command.example.com', '/api/health', () => json({}, 503)),
  }
  for (const [app, answer] of Object.entries(cases)) {
    const { create, steps } = await world({ answer })
    const installer = create()
    await installer.signIn('en')
    await assert.rejects(installer.install({ ...cloud, database: 'd1' }), failed('verifyFailed', app))
    assert.equal(installer.result, null)
    assert.equal(steps.at(-1), 'verify:active')
    // Another try continues and finishes once the app is ready.
    const again = (await world()).create({ dir: installer.store.dir })
    await again.signIn('en')
    assert.equal((await again.install(again.saved)).urls.core, 'https://core.example.com')
  }
})

test('a refused sign-in fails the final check without repeated attempts', async () => {
  let logins = 0
  const { create } = await world({ answer: ({ url }) => url.href === 'https://vibe.example.com/api/auth/login'
    ? (logins++, json({}, 401)) : undefined })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install({ ...cloud, database: 'd1' }), failed('verifyFailed', 'vibe'))
  assert.equal(logins, 1)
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
  assert.equal(deploys.length, 7)
  assert.ok(deploys.every(({ config }) => !config.d1_databases && (config.name === 'blasto-core-safety'
    ? !config.hyperdrive : config.hyperdrive[0].id === 'hyperdrive-id')))
  assert.equal(deploys[1].config.vars.BLASTO_DATABASE, 'hyperdrive_mysql')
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
  assert.deepEqual(second.saved, { ...cloud, database: 'd1', safetyMode: 'enforce' })
  await assert.rejects(second.install({ ...cloud, database: 'mysql' }), code('installDifferent'))
  assert.deepEqual(await second.install(second.saved), before)
  const repeated = requests.slice(count)
  assert.ok(!repeated.some(({ url }) => url.endsWith('/d1/database') || /setup$|signup$|invites$|settings$/.test(url)))
})

test('existing apps, addresses and foreign domains stop the install', async () => {
  const taken = (await world({ scripts: ['blasto-core'] })).create()
  await taken.signIn('en')
  await assert.rejects(taken.check(cloud), code('appExists'))

  const other = (await world()).create()
  await assert.rejects(other.check({ ...cloud, domain: 'other.org' }), code('domainNotInCloudflare'))

  const { create, commands } = await world({ conflicts: true })
  const installer = create()
  await installer.signIn('en')
  await assert.rejects(installer.install({ ...cloud, database: 'd1' }), code('addressesTaken'))
  assert.equal(commands.filter(({ args }) => args[0] === 'deploy').length, 1)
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
  const { create, commands, requests, steps } = await world()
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
  assert.equal(services.vibe.environment.VIBE_HOST, '127.0.0.1')
  const caddy = fs.readFileSync(installer.store.path('server', 'Caddyfile'), 'utf8')
  assert.match(caddy, /basic_auth/)
  assert.ok(!caddy.includes(password))
  const login = commands.find(({ name, args }) => name === 'docker' && args[0] === 'login')
  assert.equal(login.input, 'registry-password')
  assert.ok(!commands.some(({ args }) => args.join(' ').includes(password)))
  assert.ok(requests.some(({ url }) => url === 'http://localhost:8082/api/setup'))
  // The container that sends the heartbeats shares its three tokens only with Vibe.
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
  assert.equal(requests.filter(({ url }) => url.endsWith('/api/settings')).length, 2)
  assert.equal(steps.at(-1), 'verify:done')
  // Command Center has no sign-in here.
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

test('on-premise with a domain checks DNS first', async () => {
  const { create } = await world()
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
  assert.equal(deploys.length, 7)
  assert.ok(deploys.every(({ config }) => !config.d1_databases && (config.name === 'blasto-core-safety'
    ? !config.hyperdrive : config.hyperdrive[0].id === 'hyperdrive-id')))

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

test('domains are accepted the way people type them', () => {
  for (const input of ['example.com', ' Example.COM ', 'https://www.example.com/shop?x=1', 'example.com.'])
    assert.equal(normalizeDomain(input), 'example.com')
  assert.equal(normalizeDomain('münchen.de'), 'xn--mnchen-3ya.de')
  for (const input of ['', 'example', '127.0.0.1', 'a b.com', 'x_y.com'])
    assert.throws(() => normalizeDomain(input), code('domainInvalid'))
})
