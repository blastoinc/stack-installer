// Runs in CI, where Docker is available. Checks that real tools accept what the installer writes.
const test = require('node:test')
const dockerOptions = require('./docker')
const { safetySettings } = require('../../src/engine/core-safety')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { grant, packages, tempDir } = require('../helpers')
const { composeFile, caddyfile, initSql } = require('../../src/engine/compose')
const { hostnames, publicUrls, workerSettings } = require('../../src/engine/services')
const { workerConfig, companionConfig } = require('../../src/engine/cloudflare')
const { normalize } = require('../../src/engine/email')
const { createRunner } = require('../../src/engine/run')
const { unpackPackage } = require('../../src/engine/packages')
const { Store } = require('../../src/engine/store')

const docker = (args, options) => execFileSync('docker', args, { encoding: 'utf8', ...options })
const secret = name => name + '$ecret'

for (const hosts of [null, hostnames('example.com')]) test(`compose and Caddy accept the files (${hosts ? 'domain' : 'local'})`, dockerOptions, async () => {
  const dir = tempDir()
  const hash = docker(['run', '--rm', '-i', 'caddy:2', 'caddy', 'hash-password'], { input: 'password\n' }).match(/\$2[aby]\$\S+/)[0]
  fs.writeFileSync(path.join(dir, 'compose.json'), composeFile({ safety: safetySettings(new Store(dir)), grant: await grant(dir), hosts, urls: publicUrls(hosts), secret }))
  fs.writeFileSync(path.join(dir, 'Caddyfile'), caddyfile({ hosts, email: 'owner@example.com', passwordHash: hash }))
  fs.writeFileSync(path.join(dir, 'init.sql'), initSql())
  docker(['compose', '--file', path.join(dir, 'compose.json'), 'config', '--quiet'])
  docker(['run', '--rm', '-v', path.join(dir, 'Caddyfile') + ':/etc/caddy/Caddyfile:ro', 'caddy:2',
    'caddy', 'validate', '--config', '/etc/caddy/Caddyfile'])
})

test('Docker accepts Compose with Gmail delivery', dockerOptions, async () => {
  const dir = tempDir()
  const email = normalize({ provider: 'gmail', user: 'mail@example.com', password: 'gmail-app-password', from: 'noreply@example.com' })
  fs.writeFileSync(path.join(dir, 'compose.json'), composeFile({ safety: safetySettings(new Store(dir)), grant: await grant(dir),
    hosts: null, urls: publicUrls(null), secret, email }))
  docker(['compose', '--file', path.join(dir, 'compose.json'), 'config', '--quiet'])
})

test('Docker accepts the files for the customer\'s own MySQL server', dockerOptions, async () => {
  const dir = tempDir()
  const mysql = { address: 'host.docker.internal', port: 3306, user: 'app', password: 'p$ss', database: 'blasto', encryption: 'verified', ca: 'certificate' }
  fs.writeFileSync(path.join(dir, 'compose.json'), composeFile({ safety: safetySettings(new Store(dir)), grant: await grant(dir), hosts: null, urls: publicUrls(null), secret, mysql }))
  docker(['compose', '--file', path.join(dir, 'compose.json'), 'config', '--quiet'])
})

test('the gateway protects Vibe and MySQL creates every database', dockerOptions, async () => {
  const dir = tempDir()
  const full = JSON.parse(composeFile({ safety: safetySettings(new Store(dir)), grant: await grant(dir), hosts: null, urls: publicUrls(null), secret }))
  const hash = docker(['run', '--rm', '-i', 'caddy:2', 'caddy', 'hash-password'], { input: 'password\n' }).match(/\$2[aby]\$\S+/)[0]
  // Stands in for Vibe and also lists the heartbeats that arrive.
  const vibe = 'let beats=[];require("http").createServer((q,r)=>q.method==="POST"?(q.on("data",d=>beats.push(q.headers.authorization+" "+d)),r.end()):r.end(q.url==="/beats"?beats.join():[q.headers["x-blasto-user-id"],q.headers.authorization,process.env.TOKEN].join())).listen(3000,"127.0.0.1")'
  const { gateway, mysql } = full.services
  const file = { name: 'blasto-stack-test', volumes: { 'gateway-data': {}, 'mysql-data': {} }, services: { gateway, mysql,
    'vibe-heartbeat': { ...full.services['vibe-heartbeat'], image: 'node:22-alpine' },
    vibe: { ...full.services.vibe, image: 'node:22-alpine', command: ['node', '-e', vibe], environment: { TOKEN: full.services.core.environment.CORE_API_TOKEN }, volumes: [] } } }
  fs.writeFileSync(path.join(dir, 'compose.json'), JSON.stringify(file))
  fs.writeFileSync(path.join(dir, 'Caddyfile'), caddyfile({ hosts: null, email: 'owner@example.com', passwordHash: hash }))
  fs.writeFileSync(path.join(dir, 'init.sql'), initSql())
  const compose = args => docker(['compose', '--file', path.join(dir, 'compose.json'), ...args])
  try {
    compose(['up', '--detach', '--wait'])
    const tables = compose(['exec', '-T', 'mysql', 'sh', '-c', 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -ublasto -N -e "$1"', 'mysql',
      'SHOW DATABASES; SHOW TABLES FROM website'])
    for (const name of ['core', 'admin', 'bots', 'pulse', 'command_center', 'vibe', 'billing_records']) assert.match(tables, new RegExp(`^${name}$`, 'm'))
    let response
    for (let attempt = 0; attempt < 20; attempt++) {
      response = await fetch('http://localhost:8085/', { headers: { 'X-Blasto-User-Id': 'someone@else',
        Authorization: 'Basic ' + Buffer.from('owner@example.com:password').toString('base64') } }).catch(() => null)
      if (response?.ok) break
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    assert.equal(await response.text(), 'owner@example.com,,coreToken$ecret')
    assert.equal((await fetch('http://localhost:8085/')).status, 401)
    let beats = ''
    for (let attempt = 0; attempt < 80 && !beats.includes('bots'); attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 1000))
      beats = await (await fetch('http://localhost:8085/beats', {
        headers: { Authorization: 'Basic ' + Buffer.from('owner@example.com:password').toString('base64') } })).text()
    }
    for (const [service, name] of [['worker', 'vibeWorkerToken'], ['core', 'coreToken'], ['bots', 'vibeBotsToken']])
      assert.ok(beats.includes(`Bearer ${name}$ecret {"service":"${service}"}`), beats)
  } finally { compose(['down', '--volumes']) }
})

for (const [id, database] of [['core', 'hyperdrive'], ['core', 'd1'], ['command-center', 'd1'], ['vibe', 'd1']])
  test(`Wrangler accepts the generated configuration of ${id} for ${database}`, async () => {
    const dir = tempDir()
    const store = new Store(path.join(dir, 'state'))
    const access = await grant(dir)
    const pack = await unpackPackage({ store }, id, access.release.packages[id])
    const settings = workerSettings({ grant: access, database, urls: publicUrls(hostnames('example.com')), secret,
      email: normalize({ provider: 'cloudflare', from: 'noreply@example.com' }) })[id]
    const file = path.join(dir, id + '.json'), secrets = path.join(dir, id + '.secrets.json')
    fs.writeFileSync(file, JSON.stringify(workerConfig({ id, accountId: '0'.repeat(32), variant: pack.manifest.variants[database],
      dir: pack.dir, database, databaseId: '0'.repeat(32),
      vars: { ...settings.vars, ...(id === 'core' && safetySettings(store).core) }, sendEmail: settings.sendEmail })))
    fs.writeFileSync(secrets, JSON.stringify(settings.secrets))
    const { stdout } = await createRunner({ log: console.log })('wrangler', ['deploy', '--dry-run', '--config', file, '--secrets-file', secrets], { cwd: dir })
    assert.match(stdout, database === 'd1' ? /env\.DB/ : /env\.HYPERDRIVE/)
    assert.match(stdout, /env\.EMAIL\b/)
    if (id !== 'core') assert.match(stdout, /env\.CORE\b/)
  })

test('Wrangler accepts the companion Worker vibe-heartbeat', async () => {
  const id = 'vibe-heartbeat', dir = tempDir()
  const settings = workerSettings({ grant: await grant(dir), database: 'd1', urls: publicUrls(hostnames('example.com')), secret })[id]
  const main = path.join(dir, id, 'index.mjs'), file = path.join(dir, id + '.json'), secrets = path.join(dir, id + '.secrets.json')
  fs.mkdirSync(path.dirname(main))
  fs.copyFileSync(path.join(__dirname, '../../src/engine/workers', id + '.mjs'), main)
  fs.writeFileSync(file, JSON.stringify(companionConfig({ id, accountId: '0'.repeat(32), main, vars: settings.vars })))
  fs.writeFileSync(secrets, JSON.stringify(settings.secrets))
  const { stdout } = await createRunner({ log: console.log })('wrangler', ['deploy', '--dry-run', '--config', file, '--secrets-file', secrets], { cwd: dir })
  assert.match(stdout, /env\.VIBE_URL/)
})

test('Wrangler accepts the private Core service binding without a database', async () => {
  const dir = tempDir()
  const store = new Store(path.join(dir, 'state'))
  const id = 'core-safety'
  const items = await packages(dir, [id])
  const pack = await unpackPackage({ store }, id, items[id])
  const config = workerConfig({ id, accountId: '0'.repeat(32), variant: pack.manifest.variants.d1,
    dir: pack.dir, database: 'd1', vars: safetySettings(store).vars })
  const file = path.join(dir, 'safety.json')
  fs.writeFileSync(file, JSON.stringify(config))
  const { stdout } = await createRunner()('wrangler', ['deploy', '--dry-run', '--config', file], { cwd: dir })
  assert.match(stdout, /env\.CORE_SERVICE/)
  assert.doesNotMatch(stdout, /env\.(DB|HYPERDRIVE)/)
})
