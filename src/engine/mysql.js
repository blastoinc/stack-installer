const dns = require('node:dns/promises')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const tls = require('node:tls')
const { ca: amazon } = require('aws-ssl-profiles')
const { Stop } = require('./stop')
const { dockerHost } = require('./services')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')

const nearby = new net.BlockList()
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]]) nearby.addSubnet(address, bits, 'ipv4')
for (const [address, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) nearby.addSubnet(address, bits, 'ipv6')
const isNearby = ({ address }) => nearby.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4')
const isLoopback = host => host === 'localhost' || /^127\./.test(host)

const signInProblems = {
  ER_ACCESS_DENIED_ERROR: 'mysqlLogin', ER_ACCESS_DENIED_NO_PASSWORD_ERROR: 'mysqlLogin', ER_HOST_NOT_PRIVILEGED: 'mysqlLogin',
  ER_BAD_DB_ERROR: 'mysqlDatabase', ER_DBACCESS_DENIED_ERROR: 'mysqlDatabase', ER_SECURE_TRANSPORT_REQUIRED: 'mysqlCertificate',
}
// Cloudflare connects once before it accepts a Hyperdrive configuration and answers with these numbers.
const cloudflareProblems = {
  2008: 'mysqlBlocked', 2009: 'mysqlPrivate', 2010: 'mysqlBlocked', 2011: 'mysqlBlocked', 2012: 'mysqlNoEncryption',
  2013: 'mysqlLogin', 2014: 'mysqlDatabase', 2016: 'mysqlPermission',
}
const cloudflareProblem = (error, host) => error.code === 'cloudflareRefused' && cloudflareProblems[error.vars.number]
  ? new Stop(cloudflareProblems[error.vars.number], { host }) : error

// The listener stays, so an error on the closing socket of a failed sign-in cannot end the installer.
const connectMysql = options => new Promise((resolve, reject) => {
  const connection = require('mysql2').createConnection(options)
  connection.once('connect', () => resolve(connection.promise()))
  connection.on('error', reject)
})

function normalizeServer({ host, port, database, user, password }) {
  const clean = value => String(value ?? '').trim()
  const server = { host: clean(host).toLowerCase(), port: Number(clean(port) || 3306), database: clean(database), user: clean(user) }
  if (server.host.length > 253 || !/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(server.host) ||
      !Number.isInteger(server.port) || server.port < 1 || server.port > 65535 ||
      !/^[\w-]{1,64}$/.test(server.database) || !/^[\x21-\x7e]{1,32}$/.test(server.user)) throw new Stop('mysqlDetails')
  // The drivers of the apps encode other characters differently, so some apps could not sign in.
  if (!/^[\x20-\x7e]{1,1024}$/.test(password ?? '')) throw new Stop('mysqlPassword')
  return { ...server, password }
}

/** A MySQL server that the customer already has. Nothing outside the given database is touched. */
class OwnMysql {
  constructor({ store, log = () => {}, hide = () => {}, onpremise, connect, lookup }) {
    Object.assign(this, { store, log, hide, onpremise })
    this.connect = connect ?? connectMysql
    this.lookup = lookup ?? (host => dns.lookup(host, { all: true }))
  }

  /**
   * Signs in and checks the permissions the apps need. Without details it tests the saved server again.
   * Returns the server without its password.
   */
  async test({ target, ...details }) {
    this.current = undefined
    const { mysqlServer: saved } = this.store.state
    const server = normalizeServer({ ...saved, password: this.store.secrets.mysqlServer, ...details })
    this.hide(server.password)
    if (saved && ['host', 'port', 'database'].some(name => saved[name] !== server[name])) throw new Stop('installDifferent')

    const { host, port, database, user } = server
    const cloud = target === 'cloudflare'
    const local = isLoopback(host)
    let near = local
    if (!near) try { near = (await this.lookup(host)).every(isNearby) } catch { throw new Stop('mysqlUnreachable', { host, port }) }
    if (cloud && near) throw new Stop('mysqlPrivate')
    if (!cloud) await this.onpremise.prepareDial()

    // Amazon signs database certificates with its own authorities, which no computer trusts by default.
    const ca = host.endsWith('.rds.amazonaws.com') ? [...tls.rootCertificates, ...amazon].join('\n') : undefined
    const access = { ...server, target, ca, address: local ? dockerHost : host }
    const ssl = { minVersion: 'TLSv1.2' }
    const attempts = []
    // A certificate is issued for a name, and the driver would skip that check for a numeric address.
    if (!net.isIP(access.address)) attempts.push(['verified', { ssl: { ...ssl, verifyIdentity: true, ...(ca && { ca }) } }])
    // Hyperdrive encrypts by default without asking for a certificate authority. Many servers sign their own certificate.
    if (cloud) attempts.push(['encrypted', { ssl: { ...ssl, rejectUnauthorized: false } }])
    // On-premise, some apps offer only a verified certificate or no encryption, so the latter stays on private networks.
    else if (near) attempts.push(['plain', { allowPublicKeyRetrieval: true }])

    let reason = 'mysqlCertificate'
    for (const [encryption, options] of attempts) {
      try {
        const connection = await this.open(access, options)
        this.current = { ...access, encryption, options }
        try { await this.checkPermissions(connection) } finally { await connection.end().catch(() => {}) }
        return { host, port, database, user, encryption }
      } catch (error) {
        this.current = undefined
        if (error instanceof Stop) throw error
        this.log(`MySQL test: ${error.code ?? ''} ${error.message}`)
        if (error.code === 'HANDSHAKE_NO_SSL_SUPPORT') reason = 'mysqlNoEncryption'
        else if (error.code === 'HANDSHAKE_SSL_ERROR') reason = 'mysqlCertificate'
        else if (signInProblems[error.code]) throw new Stop(signInProblems[error.code])
        else if (error.errno > 0) throw new Stop('mysqlRefused')
        else throw cloud ? new Stop('mysqlUnreachable', { host, port }) : new Stop('mysqlUnreachableDocker', { host, port })
      }
    }
    throw new Stop(reason)
  }

  open({ target, address, port, database, user, password }, options) {
    return this.connect({ host: address, port, database, user, password, connectTimeout: 20000, ...options,
      // The apps run in Docker, so the test starts there too.
      ...(target !== 'cloudflare' && { stream: () => this.onpremise.dial(address, port) }) })
  }

  async checkPermissions(connection) {
    const table = 'blasto_installer_check'
    try {
      const [[{ version }]] = await connection.query('SELECT VERSION() AS version')
      if (parseInt(version) < 8 || /mariadb/i.test(version)) throw new Stop('mysqlVersion')
      for (const sql of [`CREATE TABLE IF NOT EXISTS ${table}(id INT NOT NULL PRIMARY KEY)`, `REPLACE INTO ${table}(id) VALUES(1)`,
        `UPDATE ${table} SET id=2`, `SELECT id FROM ${table}`, `DELETE FROM ${table}`, `DROP TABLE ${table}`]) await connection.query(sql)
    } catch (error) { throw this.queryProblem(error) }
  }

  queryProblem(error) {
    if (error instanceof Stop) return error
    this.log(`MySQL: ${error.code ?? ''} ${error.message}`)
    return new Stop('mysqlPermission')
  }

  /** Whether the saved sign-in is still the one that was tested last. */
  get unchanged() {
    const { state, secrets } = this.store
    return state.mysqlServer?.user === this.current.user && secrets.mysqlServer === this.current.password
  }

  save() {
    const { host, port, database, user, password } = this.current
    this.store.keep('mysqlServer', password)
    this.store.update({ mysqlServer: { host, port, database, user } })
  }

  // The website keeps billing records in this table. It is created with the stack and stays empty until used.
  async createBilling() {
    let connection
    try {
      connection = await this.open(this.current, this.current.options)
      await connection.query(billing)
    } catch (error) { throw this.queryProblem(error) }
    finally { await connection?.end().catch(() => {}) }
  }
}

module.exports = { OwnMysql, normalizeServer, cloudflareProblem, signInProblems, cloudflareProblems }
