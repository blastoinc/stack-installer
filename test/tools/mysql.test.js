// Runs in CI, where Docker is available. Signs in to a real MySQL server the way an install does.
const test = require('node:test')
const dockerOptions = require('./docker')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const tls = require('node:tls')
const { execFileSync } = require('node:child_process')
const { grant, tempDir } = require('../helpers')
const { OwnMysql } = require('../../src/engine/mysql')
const { OnPremise } = require('../../src/engine/onpremise')
const { nodeSettings, publicUrls } = require('../../src/engine/services')
const { createRunner } = require('../../src/engine/run')
const { Store } = require('../../src/engine/store')

const docker = (args, options) => execFileSync('docker', args, { encoding: 'utf8', ...options })
const name = 'blasto-own-mysql-test'
const details = { host: 'localhost', port: 33306, database: 'blasto', user: 'app', password: 'p@ss:$w0rd' }
const certificates = tempDir()

/** Signs a certificate for the name under which containers reach this computer. */
function createCertificates() {
  const openssl = args => execFileSync('openssl', args, { cwd: certificates, stdio: 'pipe' })
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Test authority', '-keyout', 'ca-key.pem', '-out', 'ca.pem'])
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=mysql', '-addext', 'subjectAltName=DNS:host.docker.internal',
    '-keyout', 'server-key.pem', '-out', 'server.csr'])
  openssl(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem', '-CAcreateserial', '-days', '2',
    '-copy_extensions', 'copy', '-out', 'server.pem'])
  fs.chmodSync(certificates, 0o755)
  for (const file of fs.readdirSync(certificates)) fs.chmodSync(path.join(certificates, file), 0o644)
}

function create(options = {}) {
  const store = new Store(path.join(tempDir(), 'state'))
  const log = text => console.log(text)
  return new OwnMysql({ store, log, onpremise: new OnPremise({ run: createRunner({ log }), store }), ...options })
}
const code = expected => error => error.code === expected

test.before(async () => {
  if (dockerOptions.skip) return
  createCertificates()
  docker(['run', '--detach', '--name', name, '--publish', '33306:3306', '--volume', certificates + ':/certs:ro',
    '--env', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '--env', 'MYSQL_DATABASE=blasto', '--env', 'MYSQL_USER=app', '--env', 'MYSQL_PASSWORD',
    'mysql:8.4', '--ssl-ca=/certs/ca.pem', '--ssl-cert=/certs/server.pem', '--ssl-key=/certs/server-key.pem'],
  { env: { ...process.env, MYSQL_PASSWORD: details.password } })
  for (let attempt = 0; ; attempt++) try {
    // The temporary server used during the first start does not listen on TCP.
    return docker(['exec', name, 'mysqladmin', 'ping', '-h', '127.0.0.1', '--silent'], { stdio: 'pipe' })
  } catch (error) {
    if (attempt === 60) throw error
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
})
test.after(() => !dockerOptions.skip && docker(['rm', '--force', '--volumes', name]))

/** Connects from a container with the address and files that an app would get. */
async function checkApps(server, encrypted) {
  const mysql = { ...server, ca: fs.readFileSync(path.join(certificates, 'ca.pem'), 'utf8') }
  const settings = nodeSettings({ grant: await grant(tempDir()), urls: publicUrls(null), secret: value => value, local: true, mysql })
  const inside = (image, url, args, volumes = []) => docker(['run', '--rm', '--add-host', 'host.docker.internal:host-gateway',
    '--volume', path.join(certificates, 'ca.pem') + ':/etc/blasto/mysql-ca.pem:ro', '--env', 'NODE_EXTRA_CA_CERTS=/etc/blasto/mysql-ca.pem',
    '--env', 'URL', ...volumes, image, ...args], { env: { ...process.env, URL: url } }).trim().split('\n').at(-1)
  const script = `require("/tools/node_modules/mysql2/promise").createConnection({ uri: process.env.URL }).then(async db => {
    console.log("cipher:" + (await db.query("SHOW STATUS LIKE 'Ssl_cipher'"))[0][0].Value); await db.end() })`
  const cipher = encrypted ? /^cipher:\S+$/ : /^cipher:$/
  for (const url of [settings.admin.DATABASE_URL, settings.vibe.VIBE_DATABASE_URL])
    assert.match(inside('node:22-alpine', url, ['node', '-e', script], ['--volume', path.resolve('node_modules') + ':/tools/node_modules:ro']), cipher)
  const python = `import os, sqlalchemy
url = os.environ["URL"].replace("mysql://", "mysql+pymysql://", 1)
with sqlalchemy.create_engine(url).connect() as db: print("cipher:" + db.exec_driver_sql("SHOW STATUS LIKE 'Ssl_cipher'").fetchone()[1])`
  // Python encrypts whenever the server offers it, also without a certificate it can verify.
  assert.match(inside('python:3.12-slim', settings.core.MYSQL_URL,
    ['sh', '-c', 'pip install --quiet --root-user-action=ignore sqlalchemy pymysql cryptography && python -c "$0"', python]), encrypted ? cipher : /^cipher:/)
}

test('a server with an unknown certificate works on a private network', dockerOptions, async () => {
  const mysql = create()
  assert.deepEqual(await mysql.test({ target: 'on-premise', ...details }),
    { host: 'localhost', port: 33306, database: 'blasto', user: 'app', encryption: 'plain' })
  await mysql.createBilling()
  const tables = docker(['exec', '--env', 'MYSQL_PWD', name, 'mysql', '-uapp', '-N', '-e', 'SHOW TABLES FROM blasto'],
    { env: { ...process.env, MYSQL_PWD: details.password } }).trim()
  assert.equal(tables, 'billing_records')
  await checkApps(mysql.current, false)
})

test('real answers of the server become clear reasons', dockerOptions, async () => {
  const mysql = create()
  const fails = (changes, expected) => assert.rejects(mysql.test({ target: 'on-premise', ...details, ...changes }), code(expected))
  await fails({ password: 'wrong' }, 'mysqlLogin')
  await fails({ database: 'missing' }, 'mysqlDatabase')
  await fails({ port: 33307 }, 'mysqlUnreachableDocker')
})

test('Cloudflare installs accept encryption without a known certificate', dockerOptions, async () => {
  const mysql = create({ lookup: async () => [{ address: '203.0.113.20' }] })
  // Docker's own network address, where the published port answers without the relay.
  const host = docker(['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']).trim()
  assert.equal((await mysql.test({ target: 'cloudflare', ...details, host })).encryption, 'encrypted')
  await assert.rejects(mysql.test({ target: 'cloudflare', ...details, host, password: 'wrong' }), code('mysqlLogin'))
})

test('a certificate that can be verified is verified by the installer and the apps', dockerOptions, async () => {
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), fs.readFileSync(path.join(certificates, 'ca.pem'), 'utf8')])
  const mysql = create()
  assert.equal((await mysql.test({ target: 'on-premise', ...details })).encryption, 'verified')
  await checkApps(mysql.current, true)
})
