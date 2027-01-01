// Runs in CI, where Docker is available. Copies real volumes and a real MySQL database for an update and brings them back.
const test = require('node:test')
const dockerOptions = require('./docker')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const mysql = require('mysql2/promise')
const { execFileSync } = require('node:child_process')
const { tempDir } = require('../helpers')
const { dumpMysql, restoreMysql } = require('../../src/engine/mysql-backup')
const { OnPremise } = require('../../src/engine/onpremise')
const { createRunner } = require('../../src/engine/run')
const { Store } = require('../../src/engine/store')

const docker = (args, options) => execFileSync('docker', args, { encoding: 'utf8', ...options })
const wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000))

test('volumes and Compose files return exactly after a new version changed them', dockerOptions, async () => {
  const store = new Store(path.join(tempDir(), 'state'))
  const onpremise = new OnPremise({ run: createRunner({ log: console.log }), store })
  const write = version => {
    fs.mkdirSync(store.path('server'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(store.path('server', 'compose.json'), JSON.stringify({ name: 'blasto-update-test',
      volumes: { 'core-data': {}, 'bots-data': {}, 'admin-data': {}, 'gateway-data': {} },
      services: { app: { image: 'caddy:2', stop_grace_period: '1s', command: ['sh', '-c', `echo ${version} >> /core/log; exec tail -f /dev/null`],
        volumes: ['core-data:/core', 'bots-data:/bots', 'admin-data:/admin', 'gateway-data:/gateway'] } } }), { mode: 0o600 })
  }
  const inside = script => docker(['compose', '--file', store.path('server', 'compose.json'), 'exec', '-T', 'app', 'sh', '-c', script]).trim()
  const listing = () => inside('cd / && find core bots -exec stat -c "%n %a %u:%g" {} + | sort; cat /core/binary | sha256sum; readlink /core/link')
  const dir = tempDir()
  try {
    write('old')
    await onpremise.up()
    inside('mkdir -p /core/deep/er; head -c 300000 /dev/urandom > /core/binary; echo secret > /core/deep/er/.hidden; ' +
      'chown -R 10001:10001 /core/deep; chmod 600 /core/deep/er/.hidden; ln -s binary /core/link; echo mine > /bots/note; echo mine > /admin/note')
    const before = listing()
    const names = await onpremise.saveVolumes(dir)
    assert.deepEqual(names.sort(), ['blasto-update-test_bots-data', 'blasto-update-test_core-data'])
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.tar')).length, 2)

    write('new')
    await onpremise.up()
    inside('rm -r /core/deep /core/binary; echo changed > /bots/note; echo extra > /bots/extra; echo changed > /admin/note; echo certificate > /gateway/kept')
    await onpremise.stop()
    await onpremise.loadVolumes(dir, names)
    await onpremise.startSaved(dir)
    // The old command ran again, so only its own log has one more line.
    assert.equal(inside('cat /core/log'), 'old\nold')
    const changing = text => text.split('\n').filter(line => !line.startsWith('core/log ')).join('\n')
    assert.equal(changing(listing()), changing(before))
    assert.equal(inside('cat /gateway/kept'), 'certificate')
    assert.equal(inside('cat /bots/note; cat /core/deep/er/.hidden; ls /bots'), 'mine\nsecret\nnote')
    // The volume of the old Admin is neither copied nor replaced.
    assert.equal(inside('cat /admin/note'), 'changed')
  } finally { docker(['compose', '--file', store.path('server', 'compose.json'), 'down', '--volumes', '--timeout', '1']) }
})

test('MySQL rows return exactly, and tables of other programs stay as they are', dockerOptions, async () => {
  const name = 'blasto-update-mysql-test', password = 'only-for-this-test'
  docker(['run', '--detach', '--name', name, '--publish', '127.0.0.1:33317:3306', '--env', 'MYSQL_ROOT_PASSWORD', '--env', 'MYSQL_DATABASE=blasto', 'mysql:8.4'],
    { env: { ...process.env, MYSQL_ROOT_PASSWORD: password } })
  let db
  try {
    for (let attempt = 0; !db; attempt++) try {
      db = await mysql.createConnection({ host: '127.0.0.1', port: 33317, user: 'root', password, database: 'blasto', ssl: { rejectUnauthorized: false } })
    } catch (error) {
      if (attempt === 60) throw error
      await wait(1)
    }
    const table = 'pulse_kv'
    // A key of text and a number, in an order that differs from the bytes, over several steps of the copy.
    await db.query('CREATE TABLE pulse_meta (name VARCHAR(20) NOT NULL, part BIGINT NOT NULL, at DATETIME(3) NOT NULL, value TEXT, PRIMARY KEY (name, part, at))')
    const meta = Array.from({ length: 1001 }, (_, i) => [['a', 'B', 'é', 'z', "it's"][i % 5], (BigInt(i % 50) * 1000000000000000000n / 6n).toString(), `2026-01-01 00:00:${String(i % 60).padStart(2, '0')}.${String(i % 1000).padStart(3, '0')}`, 'v' + i])
    await db.query('INSERT INTO pulse_meta VALUES ?', [meta])
    const metas = async () => (await db.query('SELECT name, CAST(part AS CHAR) AS part, CAST(at AS CHAR) AS at, value FROM pulse_meta ORDER BY value'))[0]
    const metaBefore = await metas()
    assert.equal(metaBefore.length, 1001)
    await db.query(`CREATE TABLE ${table} (id VARBINARY(32) NOT NULL PRIMARY KEY, body LONGTEXT CHARACTER SET utf8mb4, latin VARCHAR(40) CHARACTER SET latin1,
      raw LONGBLOB, data JSON, amount DECIMAL(20,6), ratio DOUBLE, small FLOAT, count BIGINT UNSIGNED, flag BIT(3), day DATE, at TIMESTAMP(6) NULL,
      made TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), token VARCHAR(36) DEFAULT (UUID()),
      doubled BIGINT UNSIGNED GENERATED ALWAYS AS (count + 1) STORED)`)
    await db.query('CREATE TABLE shop_orders (id INT AUTO_INCREMENT PRIMARY KEY, note TEXT)')
    const insert = `INSERT INTO ${table} (id, body, latin, raw, data, amount, ratio, small, count, flag, day, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    await db.query(insert, [Buffer.from([0, 255, 39, 92]), "It's 日本 👩‍🚀 \\ \n\0 end", 'Málaga', Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      JSON.stringify({ a: [1, null, 'ñ 👍'], big: 12345678901234 }), '12345678901234.123456', 0.1 + 0.2, 0.123456789, '18446744073709551614', Buffer.from([5]), '2026-02-28', '2026-03-29 02:30:00.123456'])
    await db.query(insert, [Buffer.from('empty'), '', '', Buffer.alloc(0), '{}', 0, 0, 0, 0, Buffer.from([0]), null, null])
    await db.query(insert, [Buffer.from('null'), ...Array(11).fill(null)])
    for (let i = 0; i < 450; i++) await db.query(insert, [Buffer.from('row' + i), 'x'.repeat(i * 20), ...Array(10).fill(null)])
    const all = async () => (await db.query(`SELECT *, small + 0E0 AS exact FROM ${table} ORDER BY id`))[0]
    const before = await all(), file = path.join(tempDir(), 'mysql.jsonl.gz')
    assert.equal(before.length, 453)
    const created = async name => (await db.query('SHOW CREATE TABLE ' + name))[0][0]['Create Table']
    const definitions = await Promise.all([table, 'pulse_meta'].map(created))
    await dumpMysql(db, file)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)

    await db.query(`DELETE FROM ${table} WHERE id LIKE 'row1%'`)
    await db.query(`UPDATE ${table} SET body = 'changed'`)
    await db.query(insert, [Buffer.from('later'), 'saved after the update', ...Array(10).fill(null)])
    await db.query(`ALTER TABLE ${table} ADD COLUMN added INT NOT NULL DEFAULT 7`)
    await db.query(`ALTER TABLE ${table} DROP COLUMN amount`)
    await db.query("UPDATE pulse_meta SET value = 'changed' WHERE part > 0")
    await db.query("INSERT INTO shop_orders (note) VALUES ('keep me')")

    // A damaged copy changes nothing.
    const changed = await all(), half = file + '.half'
    fs.writeFileSync(half, fs.readFileSync(file).subarray(0, -200))
    await assert.rejects(restoreMysql(db, half))
    await assert.rejects(restoreMysql(db, file + '.missing'), { code: 'ENOENT' })
    assert.deepEqual(await all(), changed)

    await db.query('RENAME TABLE pulse_meta TO pulse_meta_new')
    await restoreMysql(db, file)
    assert.deepEqual(await all(), before)
    assert.deepEqual(await metas(), metaBefore)
    assert.deepEqual(await Promise.all([table, 'pulse_meta'].map(created)), definitions)
    // Again, as after a restore that stopped in the middle, and now without a change to any definition.
    await db.query(`DELETE FROM ${table} LIMIT 100`)
    await restoreMysql(db, file)
    assert.deepEqual(await all(), before)
    assert.equal((await db.query('SELECT note FROM shop_orders'))[0][0].note, 'keep me')
  } finally {
    await db?.end().catch(() => {})
    docker(['rm', '--force', '--volumes', name])
  }
})

/** Stands in for every app: notes each start in its volume, and refuses data that a newer version changed. */
const standIn = `const fs = require('fs'), { VERSION } = process.env, schema = '/data/schema'
fs.appendFileSync('/data/log', VERSION + '\\n')
if (VERSION === '1.2.0') fs.writeFileSync(schema, '2')
const usable = VERSION === '1.2.0' || !fs.existsSync(schema)
fs.writeFileSync('/data/status', JSON.stringify({ version: VERSION, usable }))
setInterval(() => {}, 1 << 30); process.on('SIGTERM', () => process.exit())`

test('a whole server is updated and goes back with real containers, volumes and MySQL', dockerOptions, async () => {
  const { world, release, json, ids } = require('../helpers')
  const project = 'blasto-update-full-test', image = 'blasto-update-test-app', versions = ['1.0.0', '1.1.0', '1.2.0']
  const build = tempDir()
  fs.writeFileSync(path.join(build, 'app.js'), standIn)
  fs.writeFileSync(path.join(build, 'Dockerfile'), 'FROM node:22-alpine\nARG VERSION\nENV VERSION=$VERSION\nCOPY app.js /app.js\nENTRYPOINT ["node", "/app.js"]\n')
  for (const version of versions) docker(['build', '--quiet', '--build-arg', 'VERSION=' + version, '--tag', `${image}:${version}`, build])
  let broken = false, saved = false
  const query = text => docker(['exec', project + '-mysql-1', 'sh', '-c', 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -h127.0.0.1 -ublasto -N -e "$1"', 'mysql', text], { stdio: 'pipe' }).trim()
  const status = app => JSON.parse(docker(['exec', `${project}-${app}-1`, 'cat', '/data/status']))
  const place = await world({ answer: ({ url, app }) => {
    if (url.pathname !== '/api/health' || !['bots', 'pulse'].includes(app)) return
    const { version, usable } = status(app)
    if (app === 'pulse') return json({}, broken && version === '1.2.0' ? 500 : 200)
    // The old release runs again, and its Admin saves something before the data of the apps returns.
    if (!usable && !saved) { query("INSERT INTO admin.records VALUES ('while going back')"); saved = true }
    return json({ safe_mode: !usable })
  } })
  const real = createRunner({ log: () => {} })
  const digests = new Map(ids.flatMap(id => versions.map(version => [require('node:crypto').createHash('sha256').update(id + version).digest('hex'), version])))
  /** The images come from this computer, no port is opened, and the names cannot meet a real install. */
  const run = async (command, args, options) => {
    if (command !== 'docker' || ['info'].includes(args[0])) return place.create().shared.run(command, args, options)
    if (args.at(-2) === 'pull') return { code: 0, stdout: '', stderr: '' }
    // Only the volumes and the network. The installer looks for its copies under their own names.
    args = args.map(value => value.replaceAll('source=blasto-stack_', `source=${project}_`).replace(/^blasto-stack_default$/, project + '_default'))
    if (args[1] === '--file') {
      const file = args[2], text = fs.readFileSync(file, 'utf8'), init = path.join(path.dirname(file), 'init.sql')
      // The database that an install from before Blasto was free also has.
      if (!fs.readFileSync(init, 'utf8').includes('admin')) fs.appendFileSync(init, "CREATE DATABASE admin;\nGRANT ALL PRIVILEGES ON admin.* TO 'blasto'@'%';\n")
      const config = JSON.parse(text.replace(/ghcr\.io\/blastoinc\/[\w-]+(?::([\d.]+)|@sha256:(\w+))/g, (_, tag, digest) => `${image}:${tag ?? digests.get(digest)}`))
      config.name = project
      for (const service of Object.values(config.services)) { delete service.ports; service.stop_grace_period = service.image.startsWith('mysql') ? '20s' : '2s' }
      const copy = path.join(build, 'compose.json')
      fs.writeFileSync(copy, JSON.stringify(config))
      args = ['compose', '--project-directory', path.dirname(file), '--file', copy, ...args.slice(3)]
    }
    return real(command, args, options)
  }
  const create = () => place.create({ run, sleep: ms => wait(Math.min(ms, 500) / 1000) })
  const offer = async version => fs.writeFileSync(place.releaseFile, JSON.stringify(await release(place.dir, version)))
  const sql = async text => {
    for (let attempt = 0; ; attempt++) try {
      return query(text)
    } catch (error) {
      if (attempt === 60) throw error
      await wait(0.5)
    }
  }
  const running = () => ['core', 'bots', 'pulse', 'vibe', 'command-center'].map(app => status(app).version)
  const all = version => Array(5).fill(version)
  try {
    const installer = create()
    installer.setOwner('owner@example.com')
    await installer.install({ target: 'on-premise', database: 'mysql' })
    assert.deepEqual(running(), all('1.0.0'))
    await sql("CREATE TABLE core.notes (note VARCHAR(80)); INSERT INTO core.notes VALUES ('before')")
    await sql("CREATE TABLE admin.records (note VARCHAR(80)); INSERT INTO admin.records VALUES ('before')")

    await offer('1.1.0')
    assert.equal((await create().update()).version, '1.1.0')
    assert.deepEqual(running(), all('1.1.0'))
    await sql("INSERT INTO core.notes VALUES ('after the update')")
    assert.equal((await create().undo()).version, '1.0.0')
    assert.deepEqual(running(), all('1.0.0'))
    assert.equal(await sql('SELECT note FROM core.notes'), 'before\nafter the update')

    // Bots changes its data and Pulse does not start, so the old release and the data from before come back.
    await offer('1.2.0')
    broken = true
    await assert.rejects(create().update(), error => error.code === 'updateUndone' && error.vars.app === 'pulse')
    assert.deepEqual(running(), all('1.0.0'))
    assert.equal(status('bots').usable, true)
    assert.equal(create().store.state.update.data, true)
    assert.equal(await sql('SELECT note FROM core.notes'), 'before\nafter the update')
    assert.equal(saved, true)
    assert.equal(await sql('SELECT note FROM admin.records'), 'before\nwhile going back')
  } finally {
    const names = kind => docker([kind, 'ls', '--quiet', '--filter', 'label=com.docker.compose.project=' + project, ...(kind === 'container' ? ['--all'] : [])]).split('\n').filter(Boolean)
    for (const kind of ['container', 'volume', 'network']) { const found = names(kind); if (found.length) docker([kind, 'rm', ...(kind === 'network' ? [] : ['--force']), ...found]) }
    for (const version of versions) docker(['image', 'rm', '--force', `${image}:${version}`])
  }
})
