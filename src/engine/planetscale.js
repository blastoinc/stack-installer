const fs = require('node:fs')
const path = require('node:path')
const { ask, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')
const { download, sha256 } = require('./packages')
const pinned = require('./pscale.json')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')
// blasto/planetscale.blasto has the commands for PlanetScale's own tool.
const { managedName: name, managedSize: size } = constants()

const parse = text => { try { return JSON.parse(text) } catch { throw new Stop('databaseProvider') } }

// Creates a managed MySQL database that is billed through Cloudflare, then connects Hyperdrive to it.
// The user only signs in with the browser and accepts the price.
class PlanetScale {
  constructor({ run, fetch = globalThis.fetch, store, remember = () => {}, connect }) {
    Object.assign(this, { run, fetch, store, remember })
    this.connect = connect ?? (options => require('mysql2/promise').createConnection(options))
  }

  async tool() {
    const entry = pinned.files[process.platform + '-' + process.arch]
    if (!entry) throw new Stop('platformUnsupported')
    const [file, hash] = entry
    const dir = this.store.path('tools', 'pscale-' + pinned.version)
    const binary = path.join(dir, process.platform === 'win32' ? 'pscale.exe' : 'pscale')
    if (!fs.existsSync(binary)) {
      const data = await download(this.fetch, `https://github.com/planetscale/cli/releases/download/v${pinned.version}/${file}`)
      if (sha256(data) !== hash) throw new Stop('downloadDamaged')
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const archive = path.join(dir, file)
      fs.writeFileSync(archive, data)
      // Windows includes a tar that also reads zip files.
      if (file.endsWith('.zip'))
        await this.run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', archive, '-C', dir])
      else await require('tar').x({ file: archive, cwd: dir })
      fs.rmSync(archive)
    }
    return binary
  }

  async pscale(action, { org = '', stamp = '', ...options } = {}) {
    return this.run(await this.tool(), ask('ask.managed', { action, org, stamp }), options)
  }

  async signIn(ui) {
    const check = await this.pscale('check', { allowFailure: true })
    if (!check.code) return
    let output = ''
    const { code } = await this.pscale('login', { allowFailure: true, onOutput(text) {
      output += text
      const url = output.match(/"verification_url":\s*"(https:\/\/[^"]+)"/)?.[1]
      const user = output.match(/"user_code":\s*"([^"]+)"/)?.[1]
      if (url && user) {
        output = ''
        ui.browser({ service: 'planetscale', url, code: user, opened: true })
      }
    } })
    if (code) throw new Stop('databaseSignIn')
  }

  async organization(ui) {
    const list = parse((await this.pscale('organizations')).stdout).map(org => org.name)
    if (!list.length) throw new Stop('databaseNoOrganization')
    return list.length === 1 ? list[0] : ui.choose('organization', list.map(value => ({ value, label: value })))
  }

  async price(org) {
    const { code, stdout } = await this.pscale('sizes', { org, allowFailure: true })
    const row = code ? null : parse(stdout).find(item => item.name === size)
    return typeof row?.rate === 'number' ? '$' + row.rate : null
  }

  /** Returns a Hyperdrive ID. Reruns reuse the database and configuration recorded by an earlier run. */
  async provision(ui, cloudflare, accountId, onCreate = () => {}) {
    const { state } = this.store
    if (state.hyperdriveId) return state.hyperdriveId
    await this.signIn(ui)
    const org = state.mysqlOrganization ?? await this.organization(ui)
    if (!state.mysqlOrganization) {
      if (!await ui.confirm('databaseCost', { price: await this.price(org) })) throw new Stop('databaseDeclined')
      const existing = await this.pscale('show', { org, allowFailure: true })
      if (!existing.code) throw new Stop('databaseExists', { name })
      onCreate()
      // Cloudflare signs a short-lived permission to bill this database to the customer's account.
      const { stdout: proof } = await this.run('wrangler', ['hyperdrive', 'planetscale', 'signature'],
        { env: { CLOUDFLARE_ACCOUNT_ID: accountId } })
      const { signature } = parse(proof)
      this.remember(signature)
      await this.pscale('create', { org, input: proof })
      this.store.update({ mysqlOrganization: org })
    }
    await this.ready(org)
    const access = await this.access(org)
    await this.createBilling(access)
    const id = await cloudflare.saveHyperdrive(accountId, 'blasto-stack', access)
    this.store.update({ hyperdriveId: id })
    return id
  }

  /** Creates a sign-in for the database. `password` stays valid, `backup` ends by itself. */
  async access(org, kind = 'password') {
    const { stdout } = await this.pscale(kind, { org, stamp: String(Date.now()) })
    const login = parse(stdout)
    const access = { host: login.access_host_url, user: login.username, password: login.plain_text, database: name }
    if (!access.host || !access.user || !access.password) throw new Stop('databaseProvider')
    this.remember(access.password)
    return access
  }

  /** Opens the database that this installer created, for a backup or to bring one back. */
  async open(ui) {
    await this.signIn(ui)
    const access = await this.access(this.store.state.mysqlOrganization, 'backup')
    return this.connect({ ...access, ssl: { minVersion: 'TLSv1.2', verifyIdentity: true } })
  }

  async ready(org) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const { code, stdout } = await this.pscale('branch', { org, allowFailure: true })
      if (!code && parse(stdout).ready) return
      await this.sleep(10000)
    }
    throw new Stop('databaseSlow')
  }

  sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

  // The website keeps billing records in this table. It is created with the stack and stays empty until used.
  async createBilling(access) {
    let connection
    try {
      connection = await this.connect({ ...access, ssl: { minVersion: 'TLSv1.2', verifyIdentity: true } })
      await connection.query(billing)
    } catch { throw new Stop('databaseProvider') }
    finally { await connection?.end().catch(() => {}) }
  }
}

module.exports = { PlanetScale }
