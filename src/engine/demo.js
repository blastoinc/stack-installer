const { ask, strings, constants } = require('../blasto-runtime')
const { safetyMode } = require('./core-safety')
const { Installer, Stop, normalizeDomain, installDefaults } = require('./index')
const { chosenStorage: storageFor } = require('./storage')
const { hostnames, publicUrls } = require('./services')
const { normalizeServer } = require('./mysql')
const { normalize, publicEmail } = require('./email')
const { wantsConnectCore } = require('./connectors')

const { demo } = constants()

// Plays the whole journey without a network, an account or any change outside memory.
class DemoInstaller {
  constructor({ ui, speed = 1 }) {
    this.ui = ui
    this.saved = null
    this.result = null
    this.wait = ms => new Promise(resolve => setTimeout(resolve, ms * speed))
  }

  async signIn() {
    this.ui.browser({ service: 'blasto', url: demo.page, code: demo.code, demo: true })
    await this.wait(1500)
    this.user = { email: demo.email }
    return this.user
  }

  async connectCloudflare() {
    this.ui.browser({ service: 'cloudflare', demo: true })
    await this.wait(1500)
    return { email: demo.email, accounts: demo.accounts }
  }

  async domains() { return demo.domains }

  connectEmail(details = {}) {
    return publicEmail(normalize(details, { target: details.target, domain: details.domain, ownerEmail: this.user?.email }))
  }

  async connectMysql(details) {
    const { password, ...server } = normalizeServer(details)
    await this.wait(900)
    return { ...server, encryption: 'verified' }
  }

  defaults(target) { return installDefaults(target) }

  chosenStorage(storage, target) {
    return storageFor({ storage, target, saved: this.saved?.storage, started: Boolean(this.saved) })
  }

  async check({ domain }) {
    if (domain) domain = normalizeDomain(domain)
    const hosts = domain && hostnames(domain)
    return { safetyMode: safetyMode({}), domain: domain || null, hosts, urls: publicUrls(hosts) }
  }

  steps(target) { return Installer.prototype.steps.call(this, target) }

  async install({ target, domain, database, storage, connectCore }) {
    const defaults = installDefaults(target)
    database ??= defaults.database
    storage ??= defaults.storage
    const { urls } = await this.check({ domain })
    if (ask('ask.demoPrice', strings({ target, database })) && !await this.ui.confirm('databaseCost', { price: null, demo: true }))
      throw new Stop('databaseDeclined')
    for (const id of this.steps(target)) {
      this.ui.step(id, 'active')
      await this.wait(900)
      this.ui.step(id, 'done')
    }
    this.result = { target, database, storage, email: this.user.email, password: demo.password, version: demo.version, urls,
      cloudflareCore: { status: wantsConnectCore(target, connectCore) ? 'connected' : 'skipped', scopes: [] } }
    return this.result
  }

  get updateStatus() {
    const { result, previous } = this
    return result && { installed: result.version, target: result.target, interrupted: false,
      undo: previous ? { version: previous, at: new Date().toISOString() } : null }
  }

  async checkUpdate() {
    await this.wait(900)
    return { installed: this.result.version, offered: demo.nextVersion, newer: this.result.version !== demo.nextVersion }
  }

  updateSteps() { return Installer.prototype.updateSteps.call(this) }
  undoSteps() { return Installer.prototype.undoSteps.call(this) }

  async play(steps, version, previous) {
    for (const id of steps) {
      this.ui.step(id, 'active')
      await this.wait(900)
      this.ui.step(id, 'done')
    }
    this.previous = previous
    this.result = { ...this.result, version }
    return this.result
  }

  update() { return this.play(this.updateSteps(), demo.nextVersion, this.result.version) }
  undo() { return this.play(this.undoSteps(), this.previous) }

  /** Only remembers the choice. Nothing is started on this computer. */
  background = { on: false, async turnOn() { this.on = true }, async turnOff() { this.on = false } }

  cancel() {}
}

module.exports = { DemoInstaller }
