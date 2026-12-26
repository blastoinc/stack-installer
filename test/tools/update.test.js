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
      volumes: { 'core-data': {}, 'admin-data': {}, 'gateway-data': {} },
      services: { app: { image: 'caddy:2', stop_grace_period: '1s', command: ['sh', '-c', `echo ${version} >> /core/log; exec tail -f /dev/null`],
        volumes: ['core-data:/core', 'admin-data:/admin', 'gateway-data:/gateway'] } } }), { mode: 0o600 })
  }
  const inside = script => docker(['compose', '--file', store.path('server', 'compose.json'), 'exec', '-T', 'app', 'sh', '-c', script]).trim()
  const listing = () => inside('cd / && find core admin -exec stat -c "%n %a %u:%g" {} + | sort; cat /core/binary | sha256sum; readlink /core/link')
  const dir = tempDir()
  try {
    write('old')
    await onpremise.up()
    inside('mkdir -p /core/deep/er; head -c 300000 /dev/urandom > /core/binary; echo secret > /core/deep/er/.hidden; ' +
      'chown -R 10001:10001 /core/deep; chmod 600 /core/deep/er/.hidden; ln -s binary /core/link; echo mine > /admin/note')
    const before = listing()
    const names = await onpremise.saveVolumes(dir)
    assert.deepEqual(names.sort(), ['blasto-update-test_admin-data', 'blasto-update-test_core-data'])
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.tar')).length, 2)

    write('new')
    await onpremise.up()
    inside('rm -r /core/deep /core/binary; echo changed > /admin/note; echo extra > /admin/extra; echo certificate > /gateway/kept')
    await onpremise.stop()
    await onpremise.loadVolumes(dir, names)
    await onpremise.startSaved(dir)
    // The old command ran again, so only its own log has one more line.
    assert.equal(inside('cat /core/log'), 'old\nold')
    const changing = text => text.split('\n').filter(line => !line.startsWith('core/log ')).join('\n')
    assert.equal(changing(listing()), changing(before))
    assert.equal(inside('cat /gateway/kept'), 'certificate')
    assert.equal(inside('cat /admin/note; cat /core/deep/er/.hidden; ls /admin'), 'mine\nsecret\nnote')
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
    await dumpMysql(db, file)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)

    await db.query(`DELETE FROM ${table} WHERE id LIKE 'row1%'`)
    await db.query(`UPDATE ${table} SET body = 'changed'`)
    await db.query(insert, [Buffer.from('later'), 'saved after the update', ...Array(10).fill(null)])
    await db.query(`ALTER TABLE ${table} ADD COLUMN added INT NOT NULL DEFAULT 7`)
    await db.query("UPDATE pulse_meta SET value = 'changed' WHERE part > 0")
    await db.query("INSERT INTO shop_orders (note) VALUES ('keep me')")

    // A damaged copy changes nothing.
    const changed = await all(), half = file + '.half'
    fs.writeFileSync(half, fs.readFileSync(file).subarray(0, -200))
    await assert.rejects(restoreMysql(db, half))
    await assert.rejects(restoreMysql(db, file + '.missing'), { code: 'ENOENT' })
    assert.deepEqual(await all(), changed)

    await restoreMysql(db, file)
    assert.deepEqual((await all()).map(({ added, ...row }) => { assert.equal(added, 7); return row }), before)
    assert.deepEqual(await metas(), metaBefore)
    assert.equal((await db.query('SELECT note FROM shop_orders'))[0][0].note, 'keep me')
  } finally {
    await db?.end().catch(() => {})
    docker(['rm', '--force', '--volumes', name])
  }
})
