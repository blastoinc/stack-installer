const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { safetyMode, safetySettings } = require('./core-safety')
const { Stop } = require('./stop')
const { Store, readablePassword } = require('./store')
const { createRunner } = require('./run')
const { Account } = require('./account')
const { Cloudflare } = require('./cloudflare')
const { PlanetScale } = require('./planetscale')
const { OwnMysql, cloudflareProblem } = require('./mysql')
const { OnPremise } = require('./onpremise')
const { Owners } = require('./owners')
const { unpackPackage } = require('./packages')
const { services, publicUrls, workerSettings, workerName } = require('./services')

const billingD1 = fs.readFileSync(path.join(__dirname, 'sql/billing.d1.sql'), 'utf8')
const targets = ['cloudflare', 'on-premise']
const databases = ['mysql', 'd1', 'own-mysql']
const ids = services.map(({ id }) => id)

/** Accepts whatever people type or copy: capitals, https://, www. and a trailing path. */
function normalizeDomain(input) {
  let host = ''
  try { host = new URL('https://' + String(input).trim().replace(/^[a-z]+:\/\//i, '')).hostname } catch { /* reported below */ }
  host = host.replace(/^www\./, '').replace(/\.$/, '')
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
  const labels = host.split('.')
  if (labels.length < 2 || net.isIP(host) || host.length > 220 || !labels.every(part => label.test(part))) throw new Stop('domainInvalid')
  return host
}

/**
 * The install itself, shared by the app and the command line.
 * `ui` has browser(details), choose(kind, options), confirm(kind, details) and step(id, status).
 */
class Installer {
  constructor({ ui, dir, env = process.env, fetch = globalThis.fetch, sleep, run, resolverFor, resolver, connect, busy, dial, lookup } = {}) {
    this.ui = ui
    this.env = env
    this.store = new Store(dir)
    this.abort = new AbortController()
    this.hidden = new Set()
    const remember = value => { if (value && String(value).length > 5) this.hidden.add(String(value)) }
    const redact = text => {
      // Longest first, so that a short value cannot break up a longer one and leave the rest readable.
      const values = [...this.hidden, ...Object.values(this.store.secrets)].sort((a, b) => b.length - a.length)
      for (const value of values) text = text.replaceAll(value, '[hidden]')
      return text
    }
    const signal = this.abort.signal
    const pause = sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    const log = text => {
      fs.mkdirSync(this.store.dir, { recursive: true, mode: 0o700 })
      fs.appendFileSync(this.logFile, redact(text) + '\n', { mode: 0o600 })
    }
    this.log = log
    this.remember = remember
    const shared = { run: run ?? createRunner({ log, redact, signal }), fetch, store: this.store, remember }
    this.shared = shared
    this.account = new Account({ env, fetch, sleep: pause, signal })
    this.cloudflare = new Cloudflare({ ...shared, resolverFor })
    this.planetscale = new PlanetScale({ ...shared, connect })
    this.onpremise = new OnPremise({ ...shared, resolver, busy, dial })
    // A password chosen by a person can be short, and addresses contain it in encoded form.
    const hide = password => { for (const value of [password, encodeURIComponent(password)]) this.hidden.add(value) }
    this.ownMysql = new OwnMysql({ store: this.store, log, hide, onpremise: this.onpremise, connect, lookup })
    this.owners = new Owners({ fetch, store: this.store, sleep: pause, signal })
    if (sleep) this.planetscale.sleep = sleep
  }

  get logFile() { return this.store.path('install.log') }
  /** Choices of an install that already created something. A rerun continues with them. */
  get saved() {
    const { install, mysqlServer } = this.store.state
    return install ? { ...install, ...(install.database === 'own-mysql' && { mysql: mysqlServer }) } : null
  }
  /** Addresses and sign-in of a finished install. */
  get result() {
    const { result } = this.store.state
    return result ? { ...result, password: this.store.secrets.password } : null
  }

  cancel() { this.abort.abort() }

  async signIn(language) {
    this.user = await this.account.signIn(this.ui, language)
    return this.user
  }

  connectCloudflare(options) { return this.cloudflare.signIn(this.ui, options) }
  domains(accountId) { return this.cloudflare.domains(accountId) }

  /**
   * Tests the customer's own MySQL server for the "own-mysql" choice and keeps it for the install.
   * A rerun may leave out the details to use the saved ones. The password is never returned.
   */
  async connectMysql({ target, host, port, database, user, password }) {
    if (!targets.includes(target)) throw new Stop('choiceInvalid')
    const details = { host, port, database, user, password }
    for (const name of Object.keys(details)) if (details[name] === undefined) delete details[name]
    return this.ownMysql.test({ target, ...details })
  }

  /** Checks a choice before the user confirms it and returns the addresses the apps will get. */
  async check({ target, accountId, domain }) {
    if (!targets.includes(target)) throw new Stop('choiceInvalid')
    const mode = safetyMode(this.env, this.saved)
    const options = mode ? { safetyMode: mode } : {}
    if (domain) domain = normalizeDomain(domain)
    if (target === 'cloudflare') {
      if (!domain) throw new Stop('domainInvalid')
      const { hosts, zoneId } = await this.cloudflare.plan(accountId, domain)
      await this.cloudflare.checkWorkers(accountId, mode ? [...ids, 'core-safety'] : ids)
      return { ...options, domain, hosts, zoneId, urls: publicUrls(hosts) }
    }
    await this.onpremise.checkDocker()
    const hosts = await this.onpremise.plan(domain)
    return { ...options, domain: domain || null, hosts, urls: publicUrls(hosts) }
  }

  steps(target) {
    return target === 'cloudflare' ? ['download', 'database', ...ids] : ['database', 'start', ...ids]
  }

  async step(id, work) {
    this.ui.step(id, 'active')
    const value = await work()
    this.ui.step(id, 'done')
    return value
  }

  async install({ target, accountId, domain, database }) {
    if (!databases.includes(database)) throw new Stop('choiceInvalid')
    if (database === 'own-mysql' && this.ownMysql.current?.target !== target) await this.connectMysql({ target })
    const plan = await this.check({ target, accountId, domain })
    const choice = { target, accountId: accountId ?? null, domain: plan.domain, database, ...(plan.safetyMode && { safetyMode: plan.safetyMode }) }
    if (this.saved && Object.keys(choice).some(key => this.saved[key] !== choice[key])) throw new Stop('installDifferent')
    const grant = await this.account.entitlements(target)
    if (plan.safetyMode) {
      const artifacts = target === 'cloudflare' ? grant.release.packages : grant.release.images
      if (!artifacts?.['core-safety']) throw new Stop('packageMissing', { app: 'core-safety' })
      plan.safety = safetySettings(this.store, plan.safetyMode)
      this.remember(JSON.parse(plan.safety.secrets.CORE_SAFETY_PRIVATE_KEY).d)
    }
    this.remember(grant.license.key)
    const email = this.store.state.email ?? grant.account.email
    const owner = { email, password: this.store.secret('password', readablePassword) }
    // Recorded with the first thing that is created, so a stopped attempt can still be changed.
    const begin = () => this.store.update({ install: choice, email, domain: plan.domain, hosts: plan.hosts ?? null })

    if (target === 'cloudflare') await this.installCloudflare({ ...choice, ...plan, grant, owner, begin })
    else await this.installOnPremise({ ...choice, ...plan, grant, owner, begin })
    this.store.update({ result: { target, database, email, version: grant.release.version, urls: plan.urls } })
    return this.result
  }

  async installCloudflare({ accountId, database, zoneId, hosts, urls, grant, owner, begin, safety }) {
    const { cloudflare } = this
    const binding = database === 'd1' ? 'd1' : 'hyperdrive'
    const packs = await this.step('download', async () => {
      const list = {}
      for (const id of ids) list[id] = await unpackPackage(this.shared, id, grant.release.packages?.[id])
      if (safety) {
        const pack = await unpackPackage(this.shared, 'core-safety', grant.release.packages['core-safety'])
        if (!pack.manifest.variants?.[binding]) throw new Stop('packageMissing', { app: 'core-safety' })
        list['core-safety'] = pack
      }
      return list
    })
    const databaseId = await this.step('database', async () => {
      if (database === 'mysql') {
        const id = await this.planetscale.provision(this.ui, cloudflare, accountId, begin)
        return () => id
      }
      if (database === 'own-mysql') {
        const id = await this.connectHyperdrive(accountId, begin)
        return () => id
      }
      begin()
      const created = {}
      for (const id of ids) created[id] = await cloudflare.createD1(accountId, workerName(id))
      await cloudflare.queryD1(accountId, await cloudflare.createD1(accountId, 'blasto-website'), billingD1)
      return id => created[id]
    })
    const settings = workerSettings({ grant, database: binding, urls, secret: name => this.store.secret(name) })
    if (safety) {
      Object.assign(settings.core.vars, safety.core)
      settings['command-center'].coreService = 'core-safety'
    }
    for (const id of ids) await this.step(id, async () => {
      await cloudflare.deploy({ id, accountId, pack: packs[id], database: binding, databaseId: databaseId(id), settings: settings[id] })
      if (safety && id === 'core') {
        await cloudflare.deploy({ id: 'core-safety', accountId, pack: packs['core-safety'], database: binding, settings: safety })
        await cloudflare.attach(accountId, 'core-safety', hosts.core, zoneId)
      } else await cloudflare.attach(accountId, id, hosts[id], zoneId)
      await this.owners.claim(id, urls, owner)
    })
  }

  /** Points Hyperdrive at the customer's own server. Cloudflare signs in once before it accepts the configuration. */
  async connectHyperdrive(accountId, begin) {
    const { store, ownMysql } = this
    let id = store.state.hyperdriveId
    if (!id || !ownMysql.unchanged) {
      try {
        id = await this.cloudflare.saveHyperdrive(accountId, 'blasto-stack', ownMysql.current, id)
      } catch (error) { throw cloudflareProblem(error, ownMysql.current.host) }
      begin()
      store.update({ hyperdriveId: id })
      ownMysql.save()
    }
    await ownMysql.createBilling()
    return id
  }

  async installOnPremise({ database, hosts, urls, grant, owner, begin, safety }) {
    const d1 = await this.step('database', async () => {
      if (database === 'mysql') return
      if (database === 'own-mysql') {
        begin()
        this.ownMysql.save()
        return this.ownMysql.createBilling()
      }
      return this.onpremise.createD1(this.ui, accounts => accounts.length === 1 ? accounts[0].id
        : this.ui.choose('account', accounts.map(({ id, name }) => ({ value: id, label: name }))))
    })
    begin()
    await this.step('start', () => this.onpremise.start({ grant, safety, hosts, urls, d1, ...owner,
      mysql: database === 'own-mysql' ? this.ownMysql.current : undefined }))
    // The gateway's password already protects Vibe, so it has no first sign-in to create.
    for (const id of ids) await this.step(id, () => id === 'vibe'
      ? this.owners.waitFor(urls.vibe, id, { authorization: 'Basic ' + Buffer.from(`${owner.email}:${owner.password}`).toString('base64') })
      : this.owners.claim(id, urls, owner))
  }
}

module.exports = { Installer, Stop, normalizeDomain, targets, databases, services }
