const fs = require('node:fs')
const path = require('node:path')
const { Stop } = require('./stop')
const { download, sha256 } = require('./packages')
const pinned = require('./pscale.json')

const billing = fs.readFileSync(path.join(__dirname, 'sql/billing.mysql.sql'), 'utf8')
const name = 'blasto'
const branch = 'main'
const size = 'PS_10'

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

  async pscale(args, options) {
    return this.run(await this.tool(), [...args, '--format', 'json'], options)
  }

  async signIn(ui) {
    const check = await this.pscale(['auth', 'check'], { allowFailure: true })
    if (!check.code) return
    let output = ''
    const { code } = await this.pscale(['auth', 'login'], { allowFailure: true, onOutput(text) {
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
    const list = parse((await this.pscale(['org', 'list'])).stdout).map(org => org.name)
    if (!list.length) throw new Stop('databaseNoOrganization')
    return list.length === 1 ? list[0] : ui.choose('organization', list.map(value => ({ value, label: value })))
  }

  async price(org) {
    const { code, stdout } = await this.pscale(['size', 'cluster', 'list', '--engine', 'mysql', '--org', org], { allowFailure: true })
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
      const existing = await this.pscale(['database', 'show', name, '--org', org], { allowFailure: true })
      if (!existing.code) throw new Stop('databaseExists', { name })
      onCreate()
      // Cloudflare signs a short-lived permission to bill this database to the customer's account.
      const { stdout: proof } = await this.run('wrangler', ['hyperdrive', 'planetscale', 'signature'],
        { env: { CLOUDFLARE_ACCOUNT_ID: accountId } })
      const { signature } = parse(proof)
      this.remember(signature)
      await this.pscale(['database', 'create', name, '--org', org, '--engine', 'mysql', '--cluster-size', size,
        '--cloudflare-billing', '@-'], { input: proof })
      this.store.update({ mysqlOrganization: org })
    }
    await this.ready(org)
    // The apps create their own tables, which needs the admin role on this one database.
    const { stdout } = await this.pscale(['password', 'create', name, branch, 'blasto-stack-' + Date.now(), '--role', 'admin', '--org', org])
    const login = parse(stdout)
    const access = { host: login.access_host_url, user: login.username, password: login.plain_text, database: name }
    if (!access.host || !access.user || !access.password) throw new Stop('databaseProvider')
    this.remember(access.password)
    await this.createBilling(access)
    const id = await cloudflare.createHyperdrive(accountId, 'blasto-stack', access)
    this.store.update({ hyperdriveId: id })
    return id
  }

  async ready(org) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const { code, stdout } = await this.pscale(['branch', 'show', name, branch, '--org', org], { allowFailure: true })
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
