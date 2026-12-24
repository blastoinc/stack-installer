const dns = require('node:dns/promises')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const tls = require('node:tls')
const { ca: amazon } = require('aws-ssl-profiles')
const { ask, strings, whole, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')

// The rules are in blasto/mysql.blasto. This file looks up addresses and speaks to the server.
const { signInProblems, cloudflareProblems, privateNetworks, permissionChecks } = constants()
const family = address => net.isIPv6(address) ? 'ipv6' : 'ipv4'
const nearby = new net.BlockList()
for (const network of privateNetworks) {
  const [address, bits] = network.split('/')
  nearby.addSubnet(address, Number(bits), family(address))
}
const isNearby = ({ address }) => nearby.check(address, family(address))

const cloudflareProblem = (error, host) => error.code === 'cloudflareRefused' && cloudflareProblems[error.vars.number]
  ? new Stop(cloudflareProblems[error.vars.number], { host }) : error

// The listener stays, so an error on the closing socket of a failed sign-in cannot end the installer.
const connectMysql = options => new Promise((resolve, reject) => {
  const connection = require('mysql2').createConnection(options)
  connection.once('connect', () => resolve(connection.promise()))
  connection.on('error', reject)
})

/** Checks what a person entered. Returns the server with its password. */
function normalizeServer(details) {
  const typed = strings(details, ['host', 'port', 'database', 'user', 'password'])
  const port = typed.port.trim()
  return ask('make.server', { host: typed.host.trim(), port: port && whole(port), database: typed.database.trim(), user: typed.user.trim(),
    password: typed.password, encryption: '', address: '', ca: false })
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
    if (saved && !ask('judge.sameServer', { saved: strings(saved), chosen: strings(server) })) throw new Stop('installDifferent')

    const { host, port, database, user } = server
    const cloud = target === 'cloudflare'
    let near = ask('text.loopback', host)
    if (!near) try { near = (await this.lookup(host)).every(isNearby) } catch { throw new Stop('mysqlUnreachable', { host, port }) }
    const { address, attempts, amazon: signedByAmazon } = ask('ask.connection', strings({ target, host, near, numeric: net.isIP(host) > 0 }))
    if (!cloud) await this.onpremise.prepareDial()

    const ca = signedByAmazon ? [...tls.rootCertificates, ...amazon].join('\n') : undefined
    const access = { ...server, target, ca, address }
    const ssl = { minVersion: 'TLSv1.2' }
    const drivers = {
      verified: { ssl: { ...ssl, verifyIdentity: true, ...(ca && { ca }) } },
      encrypted: { ssl: { ...ssl, rejectUnauthorized: false } },
      plain: { allowPublicKeyRetrieval: true },
    }

    let reason = 'mysqlCertificate'
    for (const encryption of attempts) {
      const options = drivers[encryption]
      try {
        const connection = await this.open(access, options)
        this.current = { ...access, encryption, options }
        try { await this.checkPermissions(connection) } finally { await connection.end().catch(() => {}) }
        return { host, port, database, user, encryption }
      } catch (error) {
        this.current = undefined
        if (error instanceof Stop) throw error
        this.log(`MySQL test: ${error.code ?? ''} ${error.message}`)
        // The next attempt uses weaker encryption. Every other problem ends the test here.
        reason = ask('ask.failure', strings({ code: error.code, answered: error.errno > 0, target }), { host, port }).next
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
    try {
      const [[{ version }]] = await connection.query('SELECT VERSION() AS version')
      if (!ask('text.version', String(version))) throw new Stop('mysqlVersion')
      for (const sql of permissionChecks) await connection.query(sql)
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
