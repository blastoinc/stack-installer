const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { world, release, json } = require('./helpers')

const cloud = { target: 'cloudflare', accountId: 'account-1', domain: 'example.com', database: 'd1' }
const server = { target: 'on-premise', database: 'mysql' }
const code = expected => error => error.code === expected
const apps = ['core', 'bots', 'pulse', 'vibe', 'command-center']

/** A finished install of version 1.0.0 with the given release on offer. With `old` it is from before Blasto was free. */
async function installed(choice, options = {}, next = {}) {
  const place = await world(options)
  const installer = place.create(next.extra)
  installer.setOwner('owner@example.com')
  await installer.install(choice)
  const offer = async (version, more) => fs.writeFileSync(place.releaseFile, JSON.stringify(await release(place.dir, version, more)))
  if (next.old) place.licensed(installer, next.old)
  if (next.version !== null) await offer(next.version ?? '1.1.0', next)
  for (const list of [place.steps, place.commands, place.requests]) list.length = 0
  // A new program, as when the person opens the installer again later.
  return { ...place, offer, installer: place.create(next.extra) }
}
const deploys = ({ commands }) => commands.filter(({ args }) => args[0] === 'deploy').map(({ config }) => config.name)
const compose = ({ commands }) => commands.filter(({ name, args }) => name === 'docker' && args[0] === 'compose' && args[1] === '--file')
  .map(({ args }) => args[3])
const volumes = ({ commands }, part) => commands.filter(({ args }) => args[0] === 'run' && args.join(' ').includes(` ${part} `))
  .map(({ args }) => args.join(' ').match(/source=(blasto-stack_[\w-]+)/)[1])
/** The programs of MySQL that ran next to the database of a server. */
const databases = ({ commands }) => commands.filter(({ args }) => args.includes('blasto-stack_default')).map(({ args }) => args.slice(args.indexOf('mysql:8.4') + 1))

test('Cloudflare moves to the next release after a backup, one app at a time', async () => {
  const place = await installed(cloud)
  const { installer, steps, requests } = place
  assert.deepEqual(installer.updateStatus, { installed: '1.0.0', target: 'cloudflare', interrupted: false, undo: null })
  assert.deepEqual(await installer.checkUpdate(), { installed: '1.0.0', offered: '1.1.0', newer: true })
  const result = await installer.update()
  assert.equal(result.version, '1.1.0')
  assert.deepEqual(steps.filter(step => step.endsWith(':active')).map(step => step.split(':')[0]), installer.updateSteps())
  assert.deepEqual(deploys(place), ['blasto-core', 'blasto-bots', 'blasto-pulse', 'blasto-vibe',
    'blasto-vibe-heartbeat', 'blasto-command-center'])
  // Each app passes its check before the next one is uploaded, and the databases were noted before the first upload.
  const { backup, phase } = installer.store.state.update
  assert.equal(phase, 'done')
  assert.equal(backup.workers['blasto-core'], 'blasto-core#1')
  assert.equal(backup.d1['d1-blasto-core'], 'bookmark-d1-blasto-core')
  assert.equal(Object.keys(backup.d1).length, 5)
  assert.equal(requests.filter(({ url }) => url.includes('restore')).length, 0)
  assert.equal(place.live['blasto-core'], 'blasto-core#2')
  assert.deepEqual(installer.updateStatus.undo.version, '1.0.0')
  await assert.rejects(installer.update(), code('updateCurrent'))
})

test('undo brings the previous version back and keeps what was saved since', async () => {
  const place = await installed(cloud)
  await place.installer.update()
  place.requests.length = 0
  const result = await place.create().undo()
  assert.equal(result.version, '1.0.0')
  for (const name of [...apps, 'vibe-heartbeat']) assert.equal(place.live['blasto-' + name], `blasto-${name}#1`)
  assert.ok(!place.requests.some(({ url }) => url.includes('time_travel/restore')))
  const again = place.create()
  assert.equal(again.updateStatus.undo, null)
  await assert.rejects(again.undo(), code('undoNothing'))
  assert.equal((await again.update()).version, '1.1.0')
})

test('an app that fails its check ends the update and brings every app back', async () => {
  // Pulse 1.1.0 never becomes healthy.
  const answer = ({ url, live, app }) => app === 'pulse' && url.pathname === '/api/health' && live['blasto-pulse'] === 'blasto-pulse#2'
    ? json({ safe_mode: true }) : undefined
  const place = await installed(cloud, { answer })
  await assert.rejects(place.installer.update(), error => error.code === 'updateUndone' && error.vars.version === '1.0.0' && error.vars.app === 'pulse')
  assert.ok(!deploys(place).includes('blasto-vibe'))
  for (const name of Object.keys(place.live)) assert.equal(place.live[name], name + '#1')
  assert.ok(!place.requests.some(({ url }) => url.includes('time_travel/restore')))
  assert.equal(place.installer.result.version, '1.0.0')
  assert.equal(place.installer.updateStatus.undo, null)
  assert.equal(place.steps.at(-1), 'restore:done')
})

test('the backup of the data returns only when the previous version cannot use what is there', async () => {
  let damaged = false, recovered = 0
  const answer = ({ url, live, app, body }) => {
    if (url.pathname === '/api/recovery/snapshots') return json({ snapshot_id: 'note-' + app })
    if (url.pathname === '/api/recovery/rollback') return recovered++, json({ snapshot_id: body.snapshot_id }, 409)
    if (app !== 'bots' || url.pathname !== '/api/health') return
    // The new version changes the database. The old one then refuses to work with it.
    if (live['blasto-bots'] === 'blasto-bots#2') { damaged = true; return json({}) }
    return json({ safe_mode: damaged })
  }
  const place = await installed(cloud, { answer })
  await place.installer.update()
  assert.deepEqual(place.installer.store.state.update.backup.snapshots, { bots: 'note-bots', pulse: 'note-pulse' })
  const fetch = async (input, options) => {
    if (String(input).includes('time_travel/restore?bookmark=bookmark-d1-blasto-bots')) damaged = false
    return place.create().shared.fetch(input, options)
  }
  assert.equal((await place.create({ fetch }).undo()).version, '1.0.0')
  assert.equal(recovered, 1)
  assert.equal(place.requests.filter(({ url }) => url.includes('time_travel/restore')).length, 5)
  assert.equal(place.create().store.state.update.data, true)
})

test('an app that can go back by itself keeps the newer data', async () => {
  let ahead = false
  const answer = ({ url, app, live }) => {
    if (url.pathname === '/api/recovery/snapshots') return json({ snapshot_id: 'note-' + app })
    if (url.pathname === '/api/recovery/rollback') { ahead = false; return json({}) }
    if (app !== 'pulse' || url.pathname !== '/api/health') return
    if (live['blasto-pulse'] === 'blasto-pulse#2') { ahead = true; return json({}) }
    return json({ safe_mode: ahead })
  }
  const place = await installed(cloud, { answer })
  await place.installer.update()
  await place.create().undo()
  assert.ok(!place.requests.some(({ url }) => url.includes('time_travel/restore')))
})

test('releases without the right signature, and older ones, are refused before anything changes', async () => {
  const place = await installed(cloud, {}, { version: null })
  const refused = async (change, expected) => {
    await place.offer('1.1.0')
    const offer = JSON.parse(fs.readFileSync(place.releaseFile, 'utf8'))
    change(offer)
    fs.writeFileSync(place.releaseFile, JSON.stringify(offer))
    await assert.rejects(place.create().update(), code(expected))
  }
  await refused(offer => delete offer.signed, 'releaseUnsigned')
  await refused(offer => { offer.version = '1.2.0' }, 'releaseUnsigned')
  await refused(offer => { offer.signed.statement = offer.signed.statement.replace('1.1.0', '1.1.1') }, 'releaseUnsigned')
  await place.offer('1.1.0', { key: crypto.generateKeyPairSync('ed25519').privateKey })
  await assert.rejects(place.create().update(), code('releaseUnsigned'))
  await place.offer('0.9.0')
  await assert.rejects(place.create().update(), code('updateCurrent'))
  // The signed hash decides, so another file under the same name does not get in.
  await refused(offer => { offer.packages.vibe = { ...offer.packages.core, sha256: offer.packages.core.sha256 } }, 'downloadDamaged')
  await place.offer('1.1.0')
  await assert.rejects(place.create({ releaseKey: '' }).update(), code('releaseUnsigned'))
  assert.deepEqual(deploys(place), [])
  assert.equal(place.create().result.version, '1.0.0')
})

test('an update that Cloudflare cannot take back needs a clear yes', async () => {
  const place = await installed(cloud, {}, { change: id => id === 'vibe' ? { migrations: [{ tag: 'v9', new_sqlite_classes: ['More'] }] } : {} })
  await assert.rejects(place.installer.update({ confirm: async () => false }), code('updateNoUndo'))
  assert.deepEqual(deploys(place), [])
  await place.installer.update()
  assert.deepEqual(place.questions, [['noUndo', {}]])
  assert.equal(place.create().updateStatus.undo, null)
  await assert.rejects(place.create().undo(), code('undoNothing'))
})

test('an update that removes the sign-in Worker of the oldest version needs a clear yes too', async () => {
  const place = await installed(cloud), name = 'blasto-command-center-identity'
  const { store } = place.installer
  store.update({ deployed: { ...store.state.deployed, [name]: true } })
  place.deployed.push(name)
  await assert.rejects(place.create().updates.update({ confirm: async () => false }), code('updateNoUndo'))
  assert.ok(place.deployed.includes(name))
  await place.create().update()
  assert.deepEqual([place.questions.length, place.deployed.includes(name), name in place.create().store.state.update.backup.workers], [1, false, false])
})

test('an older release that asks for its license after the way back does not bring back older data', async () => {
  let expired = false
  const place = await installed(cloud, { answer: ({ app, url }) => expired && app === 'bots' && url.pathname === '/api/health' ? json({}, 402) : undefined })
  await place.installer.update()
  expired = true
  assert.equal((await place.create().undo()).version, '1.0.0')
  assert.ok(!place.requests.some(({ url }) => url.includes('time_travel/restore')))
})

test('a server that does not start again after a failed backup can still be started later', async () => {
  const place = await installed(server)
  const { Stop } = require('../src/engine')
  const run = async (command, args, options) => {
    if (args.includes('up') || args.join(' ').includes('core-data')) throw new Stop('toolFailed', { tool: command })
    return place.create().shared.run(command, args, options)
  }
  await assert.rejects(place.create({ run }).update(), code('startFailed'))
  const again = place.create()
  assert.equal(again.updateStatus.interrupted, true)
  await again.undo()
  assert.deepEqual([compose(place).at(-1), again.updateStatus.interrupted, again.updateStatus.undo], ['up', false, null])
})

test('an interrupted update can only go back', async () => {
  const place = await installed(cloud)
  await place.installer.update()
  const { store } = place.create()
  store.update({ update: { ...store.state.update, phase: 'running' } })
  assert.equal(place.create().updateStatus.interrupted, true)
  await assert.rejects(place.create().update(), code('updateInterrupted'))
  assert.equal((await place.create().undo()).version, '1.0.0')
})

test('two programs never update at the same time', async () => {
  const { installer, create } = await installed(cloud)
  const lock = installer.store.path('update.lock')
  fs.writeFileSync(lock, String(process.ppid))
  await assert.rejects(installer.update(), code('updateBusy'))
  // Another program has made its lock and not written into it yet. Much later, it never will.
  fs.writeFileSync(lock, '')
  await assert.rejects(installer.update(), code('updateBusy'))
  assert.equal(fs.existsSync(lock), true)
  fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000))
  assert.equal(installer.updates.running(lock), false)
  // The program that wrote this one has ended.
  fs.writeFileSync(lock, '999999999')
  const first = installer.update()
  await assert.rejects(installer.update(), code('updateBusy'))
  await first
  assert.equal(fs.existsSync(lock), false)
  assert.equal(create().result.version, '1.1.0')
})

test('an install from before Blasto was free is updated without its license, and Admin stays as it is', async () => {
  // The Core that runs now has the last word about its owner ID, also when the note of the installer is missing.
  for (const [tenant, noted] of [['tenant-1', 'tenant-1'], ['tenant-1', undefined], [undefined, undefined]]) {
    const place = await installed(cloud, {}, { old: { tenant, noted } })
    const old = place.create()
    assert.equal(old.owner, 'owner@example.com')
    assert.equal((await old.update()).version, '1.1.0')
    const uploads = place.commands.filter(({ config }) => config)
    for (const { config, secrets } of uploads) {
      const names = Object.keys({ ...config.vars, ...secrets }).filter(name => /LICENSE|ADMIN|INVITE/.test(name))
      assert.deepEqual(names, tenant && config.name === 'blasto-core' ? ['LICENSE_TENANT_ID'] : [], config.name)
    }
    assert.equal(uploads.find(({ config }) => config.name === 'blasto-core').config.vars.LICENSE_TENANT_ID, tenant)
    assert.equal(old.store.state.tenant, tenant ?? '')
    const { backup } = old.store.state.update
    assert.equal('blasto-admin' in backup.workers, false)
    assert.deepEqual(Object.keys(backup.d1), apps.map(id => 'd1-blasto-' + id))
    assert.equal((await place.create().undo()).version, '1.0.0')
    for (const id of apps) assert.equal(place.live['blasto-' + id], `blasto-${id}#1`)
    // Nothing was read from, written to or removed from Admin and the database of the website.
    assert.equal(place.live['blasto-admin'], 'blasto-admin#1')
    assert.ok(place.deployed.includes('blasto-admin'))
    assert.deepEqual(place.requests.filter(({ url, method }) => /admin\.|blasto-(admin|website)/.test(url) || method === 'DELETE'), [])
    assert.deepEqual(place.create().store.state.d1['blasto-website'], 'd1-blasto-website')
    // Another update still knows the owner ID, although the Core that came back has other settings.
    assert.equal((await place.create().update()).version, '1.1.0')
    assert.equal(place.commands.findLast(({ config }) => config?.name === 'blasto-core').config.vars.LICENSE_TENANT_ID, tenant)
  }
})

test('a backup of an earlier installer never brings back Admin or the database of the website', async () => {
  let damaged = false
  const answer = ({ url, live, app }) => {
    if (app !== 'bots' || url.pathname !== '/api/health') return
    if (live['blasto-bots'] === 'blasto-bots#2') { damaged = true; return json({}) }
    return json({ safe_mode: damaged })
  }
  const place = await installed(cloud, { answer }, { old: { tenant: 'tenant-1', noted: 'tenant-1' } })
  await place.installer.update()
  const { stateFile } = place.installer.store, state = JSON.parse(fs.readFileSync(stateFile, 'utf8')), { backup } = state.update
  // An earlier installer also saved these. Admin has changed since then.
  Object.assign(backup.workers, { 'blasto-admin': 'blasto-admin#0' })
  for (const name of ['admin', 'website']) {
    state.d1['blasto-' + name] = 'd1-blasto-' + name
    backup.d1['d1-blasto-' + name] = 'bookmark-d1-blasto-' + name
  }
  fs.writeFileSync(stateFile, JSON.stringify(state))
  place.requests.length = 0
  const fetch = async (input, options) => {
    if (String(input).includes('time_travel/restore?bookmark=bookmark-d1-blasto-bots')) damaged = false
    return place.create().shared.fetch(input, options)
  }
  assert.equal((await place.create({ fetch }).undo()).version, '1.0.0')
  // The data of the apps did return, and nothing else.
  assert.equal(place.requests.filter(({ url }) => url.includes('time_travel/restore')).length, apps.length)
  assert.equal(place.live['blasto-admin'], 'blasto-admin#1')
  assert.deepEqual(place.requests.filter(({ url }) => /blasto-(admin|website)/.test(url)), [])
})

test('a copy of MySQL from an earlier installer leaves the tables of Admin as they are', async () => {
  const { restoreMysql } = require('../src/engine/mysql-backup')
  const file = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'blasto-mysql-')), 'mysql.gz')
  const lines = ['admin', 'bots'].flatMap(app => [{ app, table: app + '_state', columns: [{ name: 'id', type: 'int' }], create: 'CREATE ' + app },
    { rows: [['31']] }, { end: app }])
  fs.writeFileSync(file, Buffer.concat(lines.map(line => require('node:zlib').gzipSync(JSON.stringify(line) + '\n'))))
  const queries = []
  await restoreMysql({ query: async sql => { queries.push(sql); return [[{ 'Create Table': 'CREATE changed' }]] } }, file)
  assert.ok(queries.includes('CREATE bots'))
  assert.ok(queries.some(sql => sql.startsWith('INSERT INTO `bots_state`')))
  assert.deepEqual(queries.filter(sql => sql.includes('admin')), [])
})

test('a server from before Blasto was free loses the container of Admin, keeps its data and can go back', async () => {
  const place = await installed(server, {}, { old: { tenant: 'ten$ant-1', noted: undefined } })
  const installer = place.create({ run: keepsCopies(place) }), file = installer.store.path('server', 'compose.json')
  // Compose files write every $ twice.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('ten$ant-1', 'ten$$$$ant-1'))
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(JSON.parse(before).services.core.environment.LICENSE_TENANT_ID, 'ten$$ant-1')
  assert.equal((await installer.update()).version, '1.1.0')
  const { services } = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(services.admin, undefined)
  for (const [id, { environment = {} }] of Object.entries(services)) {
    assert.equal(environment.LICENSE_TENANT_ID, id === 'core' ? 'ten$$ant-1' : undefined, id)
    assert.deepEqual(Object.keys(environment).filter(name => /BLASTO_LICENSE|LICENSE_ED|ADMIN|INVITE/.test(name)), [], id)
  }
  // `up --remove-orphans` ends its container. Only `down --volumes` or `volume rm` would delete data.
  assert.ok(!place.commands.some(({ args }) => args.includes('down') || args.includes('rm') || args.includes('--volumes')))
  // Its data is in no copy, neither as a volume nor as a database.
  assert.deepEqual(volumes(place, '-cf'), apps.concat('objects').map(id => `blasto-stack_${id}-data`))
  assert.deepEqual(databases(place).map(args => args.slice(args.indexOf('--databases') + 1)), [['core', 'bots', 'pulse', 'command_center', 'vibe']])
  assert.equal((await place.create().undo()).version, '1.0.0')
  // The old Compose file starts Admin again with the volume that nobody touched.
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.deepEqual(JSON.parse(before).services.admin.volumes, ['admin-data:/data'])
  assert.equal(compose(place).at(-1), 'up')
  assert.deepEqual(volumes(place, '-xf'), [])
})

test('data that has to return never replaces what Admin saved', async () => {
  let damaged = false
  const answer = ({ url, app }) => app === 'bots' && url.pathname === '/api/health' ? json({ safe_mode: damaged }) : undefined
  const place = await installed(server, { answer }, { old: { tenant: 'tenant-1' } })
  const file = place.installer.store.path('server', 'compose.json'), before = fs.readFileSync(file, 'utf8')
  await place.create({ run: keepsCopies(place) }).update()
  const back = () => {
    damaged = true
    place.commands.length = 0
    const { run } = place.create().shared
    return place.create({ run: (command, args, options) => {
      if (args.join(' ').includes('blasto-stack_objects-data.tar')) damaged = false
      return run(command, args, options)
    } }).undo()
  }
  const { stateFile } = place.installer.store, done = fs.readFileSync(stateFile, 'utf8')
  assert.equal((await back()).version, '1.0.0')
  // Admin already runs while the apps are checked, so nothing of it may be replaced after that.
  assert.deepEqual(compose(place), ['up', 'stop', 'up', 'up'])
  assert.deepEqual(volumes(place, '-xf'), apps.concat('objects').map(id => `blasto-stack_${id}-data`))
  assert.deepEqual(databases(place), [['sh', '-c', 'exec mysql --host=mysql --user=blasto < /backup/mysql.sql']])
  assert.equal(fs.readFileSync(file, 'utf8'), before)

  // A backup of an earlier installer has the volume of Admin, and MySQL only as a whole volume. That one also holds the
  // databases of Admin and the website, so no data returns and the backup stays.
  const state = JSON.parse(done), { backup } = state.update
  delete backup.databases
  for (const id of ['admin', 'mysql']) {
    backup.volumes.push(`blasto-stack_${id}-data`)
    fs.writeFileSync(path.join(backup.dir, `blasto-stack_${id}-data.tar`), 'copy')
  }
  fs.writeFileSync(stateFile, JSON.stringify(state))
  await assert.rejects(back(), { code: 'undoIncomplete' })
  assert.deepEqual(compose(place), ['up'])
  assert.deepEqual(volumes(place, '-xf'), [])
  assert.deepEqual(databases(place), [])
  assert.ok(fs.existsSync(backup.dir))
})

test('a repair of an install from before Blasto was free keeps the owner ID and needs no license', async () => {
  for (const choice of [cloud, server]) {
    const place = await installed(choice, {}, { version: null, old: { tenant: 'tenant-1' } })
    const installer = place.create()
    await installer.install(installer.saved)
    const core = choice === cloud ? place.commands.find(({ config }) => config?.name === 'blasto-core').config.vars
      : JSON.parse(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8')).services.core.environment
    assert.equal(core.LICENSE_TENANT_ID, 'tenant-1')
    assert.equal(place.core.profile.apps.command_center.scopes.tenant_id, 'tenant-1')
    // A Core that ran without an owner ID keeps its data under the default one, whatever the old license said.
    const other = await installed(choice, {}, { version: null, old: { noted: 'tenant-1' } }), again = other.create()
    await again.install(again.saved)
    assert.equal(again.store.state.tenant, '')
    const env = choice === cloud ? other.commands.find(({ config }) => config?.name === 'blasto-core').config.vars
      : JSON.parse(fs.readFileSync(again.store.path('server', 'compose.json'), 'utf8')).services.core.environment
    assert.equal(env.LICENSE_TENANT_ID, undefined)
    installer.log('license-key-value')
    assert.equal(fs.readFileSync(installer.logFile, 'utf8').trim().split('\n').at(-1), '[hidden]')
  }
})

/** Docker that keeps copies like the real one. Command line and mounts are the ones that Docker gets. */
const keepsCopies = place => {
  const { run } = place.create().shared
  return async (command, args, options) => {
    const copy = args.join(' ').match(/source=([^,]+),target=\/backup .*(?:-cf |--result-file=)\/backup\/(\S+)/)
    if (copy) fs.writeFileSync(path.join(copy[1], copy[2]), 'copy')
    return run(command, args, options)
  }
}

test('a server stops, copies its data and starts the next release', async () => {
  const place = await installed(server)
  const installer = place.create({ run: keepsCopies(place) })
  const before = fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8')
  assert.equal((await installer.update()).version, '1.1.0')
  assert.deepEqual(compose(place), ['pull', 'stop', 'up', 'up'])
  assert.deepEqual(volumes(place, '-cf'), apps.concat('objects').map(id => `blasto-stack_${id}-data`))
  // Only MySQL runs for the copy of the databases. Its password reaches Docker through the environment.
  assert.deepEqual(place.commands.find(({ args }) => args[3] === 'up').args.slice(3), ['up', '--detach', '--no-recreate', '--wait', 'mysql'])
  assert.equal(databases(place).length, 1)
  assert.ok(!place.commands.some(({ args }) => args.join(' ').includes(installer.store.secrets.mysql)))
  assert.match(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8'), /core@sha256:/)
  const { dir } = installer.store.state.update.backup
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  assert.equal(fs.readFileSync(path.join(dir, 'server', 'compose.json'), 'utf8'), before)

  place.commands.length = 0
  await place.create().undo()
  assert.deepEqual(compose(place), ['up'])
  assert.equal(fs.readFileSync(installer.store.path('server', 'compose.json'), 'utf8'), before)
  // Only the backup of the last update stays.
  await place.create({ run: keepsCopies(place) }).update()
  assert.equal(fs.readdirSync(path.dirname(dir)).length, 1)
})

test('a server goes back to its copies when the old release cannot use the data', async () => {
  let damaged = false
  const answer = ({ url, app }) => app === 'bots' && url.pathname === '/api/health' ? json({ safe_mode: damaged }) : undefined
  const place = await installed(server, { answer })
  const keep = keepsCopies(place)
  const run = async (command, args, options) => {
    if (args[3] === 'up' && args.at(-1) !== 'mysql') damaged = !databases(place).some(([program]) => program === 'sh')
    return keep(command, args, options)
  }
  await assert.rejects(place.create({ run }).update(), code('updateUndone'))
  assert.deepEqual(compose(place), ['pull', 'stop', 'up', 'up', 'up', 'stop', 'up', 'up'])
  assert.equal(volumes(place, '-xf').length, 6)
  assert.deepEqual(databases(place).map(([program]) => program), ['mysqldump', 'sh'])
})

test('a server keeps running when the download or the backup fails', async () => {
  const place = await installed(server)
  const file = place.installer.store.path('server', 'compose.json')
  const before = fs.readFileSync(file, 'utf8')
  const { Stop } = require('../src/engine')
  const failing = part => {
    const { run } = place.create().shared
    return async (command, args, options) => {
      if (args.join(' ').includes(part)) throw new Stop('toolFailed', { tool: command })
      return run(command, args, options)
    }
  }
  await assert.rejects(place.create({ run: failing('pull') }).update(), code('downloadFailed'))
  assert.ok(!compose(place).includes('stop'))
  for (const part of ['core-data', 'mysqldump']) {
    await assert.rejects(place.create({ run: failing(part) }).update(), code('toolFailed'))
    assert.equal(place.commands.at(-1).args.at(-1), '--remove-orphans')
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.deepEqual(fs.readdirSync(place.installer.store.path('backups')), [])
  }
  assert.equal(place.create().updateStatus.interrupted, false)
})

test('an owner who changed the password can update and go back, and nothing saved since is lost', async () => {
  for (const choice of [cloud, server]) {
    const place = await installed(choice)
    place.core.owner.password = 'changed by the customer'
    const installer = place.create({ run: keepsCopies(place) })
    assert.equal((await installer.update()).version, '1.1.0')
    // One refused sign-in for the whole update, because more would lock the account.
    assert.equal(place.requests.filter(({ url }) => url.endsWith('/auth/login')).length, 1)
    assert.equal((await place.create().undo()).version, '1.0.0')
    assert.equal(place.requests.some(({ url }) => url.includes('/time_travel/restore')), false)
    assert.deepEqual(volumes(place, '-xf'), [])
  }
})

test('stopping an update during the backup starts the apps of a server again', async () => {
  const place = await installed(server)
  const { Stop } = require('../src/engine')
  const run = async (command, args, options) => {
    if (installer.abort.signal.aborted) throw new Stop('cancelled')
    if (args.join(' ').includes('core-data')) { installer.cancel(); throw new Stop('cancelled') }
    return place.create().shared.run(command, args, options)
  }
  const installer = place.create({ run })
  await assert.rejects(installer.update(), code('cancelled'))
  assert.deepEqual(compose(place), ['pull', 'stop', 'up'])
  assert.deepEqual(installer.updateStatus, { installed: '1.0.0', target: 'on-premise', interrupted: false, undo: null })
})

test('a computer that turned off during the backup only starts the apps again, and an older way back stays', async () => {
  const place = await installed(server)
  await place.create({ run: keepsCopies(place) }).update()
  await place.offer('1.2.0')
  const never = place.create()
  const { run } = never.shared
  let stopped
  const reached = new Promise(resolve => { stopped = resolve })
  const halfway = place.create({ run: (command, args, options) => args.join(' ').includes('core-data') ? (stopped(), new Promise(() => {}))
    : run(command, args, options) })
  halfway.update()
  await reached
  // The program is gone, and so is its lock.
  fs.rmSync(halfway.store.path('update.lock'))
  const again = place.create()
  assert.deepEqual([again.updateStatus.interrupted, again.updateStatus.undo.version], [true, '1.1.0'])
  await assert.rejects(again.update(), code('updateInterrupted'))
  place.commands.length = 0
  assert.equal((await again.undo()).version, '1.1.0')
  assert.deepEqual(compose(place), ['up'])
  assert.deepEqual([again.updateStatus.interrupted, again.updateStatus.undo.version], [false, '1.0.0'])
  assert.equal(fs.readdirSync(again.store.path('backups')).length, 1)
})

test('data that returned only in part returns completely on the next try', async () => {
  let damaged = false, offline = true
  const answer = ({ url, live, app }) => {
    if (app !== 'bots' || url.pathname !== '/api/health') return
    if (live['blasto-bots'] === 'blasto-bots#2') { damaged = true; return json({}) }
    return json({ safe_mode: damaged })
  }
  const place = await installed(cloud, { answer })
  await place.installer.update()
  const restored = []
  const fetch = async (input, options) => {
    const [, id] = String(input).match(/bookmark=bookmark-d1-blasto-(\w+)/) ?? []
    if (String(input).includes('time_travel/restore') && offline && restored.length === 2) return json({ success: false, errors: [{ code: 1 }] }, 500)
    if (String(input).includes('time_travel/restore')) { restored.push(id); damaged = false }
    return place.create().shared.fetch(input, options)
  }
  await assert.rejects(place.create({ fetch }).undo(), code('undoIncomplete'))
  offline = false
  assert.equal(place.create().updateStatus.interrupted, true)
  // Every app reports that it works now, and still nothing may stay from the newer version.
  assert.equal((await place.create({ fetch }).undo()).version, '1.0.0')
  assert.equal(restored.length, 2 + 5)
})

test('a repair waits for an update, refuses an interrupted one and forgets the way back of another version', async () => {
  const place = await installed(server)
  const lock = place.installer.store.path('update.lock')
  fs.writeFileSync(lock, String(process.ppid))
  const repair = async () => { const it = place.create(); it.setOwner('owner@example.com'); return it.install(it.saved) }
  await assert.rejects(repair(), code('updateBusy'))
  fs.rmSync(lock)
  await place.create({ run: keepsCopies(place) }).update()
  await repair()
  assert.equal(place.create().updateStatus.undo.version, '1.0.0')
  await place.offer('1.2.0')
  await repair()
  assert.deepEqual([place.create().updateStatus.installed, place.create().updateStatus.undo], ['1.2.0', null])
  const { store } = place.create()
  store.update({ update: { phase: 'running', from: '1.1.0', backup: { dir: store.dir } } })
  await assert.rejects(repair(), code('updateInterrupted'))
})

test('an update of a server keeps keys that only the environment of the install had', async () => {
  const keys = { S3_ACCESS_KEY_ID: 'access-1', S3_SECRET_ACCESS_KEY: 'pa$$word$1', S3_BUCKET: 'files', OPENAI_API_KEY: 'sk-kept-1' }
  const place = await world()
  const first = place.create({ env: { BLASTO_STACK_RELEASE: place.releaseFile, ...keys } })
  first.setOwner('owner@example.com')
  await first.install({ ...server, storage: 's3' })
  const running = () => JSON.parse(fs.readFileSync(first.store.path('server', 'compose.json'), 'utf8')).services
  const before = running()
  fs.writeFileSync(place.releaseFile, JSON.stringify(await release(place.dir, '1.1.0')))
  const later = place.create({ run: keepsCopies(place) })
  assert.equal((await later.update()).version, '1.1.0')
  for (const app of apps) assert.deepEqual(running()[app].environment, before[app].environment, app)
  assert.equal(running().core.environment.S3_SECRET_ACCESS_KEY, 'pa$$$$word$$1')
  later.log('key sk-kept-1')
  assert.match(fs.readFileSync(later.logFile, 'utf8'), /key \[hidden\]/)
})

test('only the package variant for the chosen database decides whether an update can be taken back', async () => {
  const place = await installed(cloud)
  const { updates } = place.installer
  const pack = (d1, hyperdrive) => ({ manifest: { variants: { hyperdrive: { config: { migrations: hyperdrive } }, d1: { config: { migrations: d1 } } } } })
  updates.installer.step = async () => {}
  for (const [d1, hyperdrive, asked] of [[[{ tag: 'v2' }], [], true], [[], [{ tag: 'v2' }], false]]) {
    let questions = 0
    await updates.prepare({ packs: { bots: pack(d1, hyperdrive) } }, async () => { questions++; return true })
    assert.equal(questions > 0, asked)
  }
})

test('an install from before the choices for files and email is updated with the defaults of a repair', async () => {
  const place = await installed(server)
  const { store } = place.installer
  const { storage, storageDir, fileServers, email, ...first } = store.state.install
  store.update({ install: first, emailDelivery: undefined })
  assert.equal((await place.create({ run: keepsCopies(place) }).update()).version, '1.1.0')
  store.reload()
  assert.deepEqual([store.state.install.storage, store.state.emailDelivery], ['local', { provider: 'later' }])
})

test('an update leaves the Cloudflare connection in Core alone and creates no token', async () => {
  const place = await installed(cloud)
  const before = place.installer.result.cloudflareCore
  assert.equal(before.status, 'connected')
  place.requests.length = 0
  await place.installer.update()
  assert.deepEqual(place.installer.result.cloudflareCore, before)
  assert.deepEqual(place.requests.filter(request => JSON.stringify(request).includes('/user/tokens') || JSON.stringify(request).includes('/api/connectors/')), [])
})

test('of several programs that find the same old lock, only one goes on', async () => {
  const { store, create } = await installed(cloud).then(place => ({ ...place, store: place.installer.store }))
  const script = `const { Installer } = require(${JSON.stringify(require.resolve('../src/engine'))})
    const { updates } = new Installer({ dir: process.argv[1], env: {} })
    updates.locked(() => new Promise(resolve => setTimeout(resolve, 1500))).then(() => console.log('worked'), error => console.log(error.code))`
  for (const old of ['999999999', null]) {
    if (old) fs.writeFileSync(store.path('update.lock'), old)
    const answers = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) =>
      require('node:child_process').execFile(process.execPath, ['-e', script, store.dir], (error, stdout) => error ? reject(error) : resolve(stdout.trim())))))
    assert.deepEqual(answers.sort(), ['updateBusy', 'updateBusy', 'updateBusy', 'worked'])
  }
  assert.equal(create().updates.busy ?? false, false)
})

test('an app that needs two minutes to get ready does not end an update, and one that needs longer does', async () => {
  for (const [needed, version] of [[24, '1.1.0'], [60, '1.0.0']]) {
    let asked = 0
    const place = await installed(cloud, { answer: ({ url, live, app }) =>
      app === 'bots' && url.pathname === '/api/health' && live['blasto-bots'] === 'blasto-bots#2' && ++asked < needed ? json({}, 503) : undefined })
    if (version === '1.1.0') await place.installer.update()
    else await assert.rejects(place.installer.update(), code('updateUndone'))
    assert.equal(place.create().updateStatus.installed, version)
  }
})
