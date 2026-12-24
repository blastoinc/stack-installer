const { safetyMode } = require('./core-safety')
const { Installer, Stop, normalizeDomain } = require('./index')
const { hostnames, publicUrls } = require('./services')
const { normalizeServer } = require('./mysql')
const { normalize, publicEmail } = require('./email')

// Plays the whole journey without a network, an account or any change outside memory.
class DemoInstaller {
  constructor({ ui, speed = 1 }) {
    this.ui = ui
    this.saved = null
    this.result = null
    this.wait = ms => new Promise(resolve => setTimeout(resolve, ms * speed))
  }

  async signIn() {
    this.ui.browser({ service: 'blasto', url: 'https://admin.blasto.dev/', code: 'DEMO-1234', demo: true })
    await this.wait(1500)
    this.user = { email: 'you@example.com' }
    return this.user
  }

  async connectCloudflare() {
    this.ui.browser({ service: 'cloudflare', demo: true })
    await this.wait(1500)
    return { email: 'you@example.com', accounts: [{ id: 'demo', name: 'Example Company' }] }
  }

  async domains() { return [{ id: '1', name: 'example.com' }, { id: '2', name: 'example.org' }] }

  connectEmail(details = {}) {
    return publicEmail(normalize(details, { target: details.target, domain: details.domain, ownerEmail: this.user?.email }))
  }

  async connectMysql(details) {
    const { password, ...server } = normalizeServer(details)
    await this.wait(900)
    return { ...server, encryption: 'verified' }
  }

  async check({ domain }) {
    if (domain) domain = normalizeDomain(domain)
    const hosts = domain && hostnames(domain)
    return { safetyMode: safetyMode({}), domain: domain || null, hosts, urls: publicUrls(hosts) }
  }

  steps(target) { return Installer.prototype.steps.call(this, target) }

  async install({ target, domain, database, storage = 'local' }) {
    const { urls } = await this.check({ domain })
    if (target === 'cloudflare' && database === 'mysql' && !await this.ui.confirm('databaseCost', { price: null, demo: true }))
      throw new Stop('databaseDeclined')
    for (const id of this.steps(target)) {
      this.ui.step(id, 'active')
      await this.wait(900)
      this.ui.step(id, 'done')
    }
    this.result = { target, database, storage, email: this.user.email, password: 'demo-only-not-a-real-password', version: 'demo', urls }
    return this.result
  }

  cancel() {}
}

module.exports = { DemoInstaller }
