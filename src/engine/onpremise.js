const dns = require('node:dns/promises')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { Stop } = require('./stop')
const { writePrivate } = require('./store')
const { composeFile, caddyfile, initSql } = require('./compose')
const { services, hostnames } = require('./services')

const portInUse = (port, host) => new Promise(resolve => {
  const server = net.createServer()
  // Low ports may need administrator rights here. Docker has them, so only a real conflict counts.
  server.once('error', error => resolve(error.code === 'EADDRINUSE'))
  server.listen(port, host, () => server.close(() => resolve(false)))
})

class OnPremise {
  constructor({ run, fetch = globalThis.fetch, store, resolver, busy = portInUse, remember = () => {} }) {
    this.run = run
    this.fetch = fetch
    this.store = store
    this.busy = busy
    this.remember = remember
    this.resolver = resolver ?? new dns.Resolver({ timeout: 4000, tries: 2 })
    if (!resolver) this.resolver.setServers(['1.1.1.1', '8.8.8.8'])
  }

  async checkDocker() {
    try {
      if ((await this.run('docker', ['compose', 'version'], { allowFailure: true })).code) throw new Stop('dockerMissing')
    } catch (error) { throw error.code === 'toolMissing' ? new Stop('dockerMissing') : error }
    if ((await this.run('docker', ['info'], { allowFailure: true })).code) throw new Stop('dockerStopped')
  }

  async publicAddress() {
    try {
      const response = await this.fetch('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(10000) })
      return (await response.text()).match(/^ip=(.+)$/m)?.[1]
    } catch { return undefined }
  }

  /** Checks that the domain points here and that nothing else uses the needed ports. */
  async plan(domain) {
    const hosts = domain && hostnames(domain)
    if (hosts) {
      const address = await this.publicAddress()
      if (!address) throw new Stop('serverOffline')
      const answers = await Promise.all(Object.values(hosts).map(host =>
        Promise.any([this.resolver.resolve4(host), this.resolver.resolve6(host)]).catch(() => [])))
      if (!answers.every(list => list.includes(address)))
        throw new Stop('domainNotPointed', { domain, address, type: address.includes(':') ? 'AAAA' : 'A' })
    }
    if (!this.store.state.started) {
      const ports = hosts ? [80, 443] : services.map(service => service.port)
      for (const port of ports)
        if (await this.busy(port, hosts ? '0.0.0.0' : '127.0.0.1')) throw new Stop('portBusy', { port })
    }
    return hosts
  }

  compose(args, options) {
    return this.run('docker', ['compose', '--file', this.store.path('server', 'compose.json'), ...args], options)
  }

  async start({ grant, hosts, urls, email, password, d1 }) {
    const missing = services.find(({ id }) => !grant.release.images?.[id])
    if (missing) throw new Stop('packageMissing', { app: missing.id })
    const { registry } = grant.release
    const secret = name => this.store.secret(name)
    if (!this.store.secrets.vibeHash) {
      const { stdout } = await this.run('docker', ['run', '--rm', '-i', 'caddy:2', 'caddy', 'hash-password'], { input: password + '\n' })
      const hash = stdout.match(/\$2[aby]\$\S+/)?.[0]
      if (!hash) throw new Stop('toolFailed', { tool: 'docker' })
      this.store.secret('vibeHash', () => hash)
    }
    writePrivate(this.store.path('server', 'compose.json'), composeFile({ grant, hosts, urls, secret, d1 }))
    writePrivate(this.store.path('server', 'Caddyfile'), caddyfile({ hosts, email, passwordHash: this.store.secrets.vibeHash }))
    const init = this.store.path('server', 'init.sql')
    fs.writeFileSync(init, initSql())
    // The database container reads this as another user. It holds no secrets.
    fs.chmodSync(init, 0o644)

    if (registry) {
      this.remember(registry.password)
      await this.run('docker', ['login', registry.host, '--username', registry.username, '--password-stdin'], { input: registry.password })
    }
    try {
      await this.compose(['pull', '--quiet'])
    } catch (error) { throw error.code === 'toolFailed' ? new Stop('downloadFailed') : error }
    finally { if (registry) await this.run('docker', ['logout', registry.host], { allowFailure: true }) }
    this.store.update({ started: true })
    try {
      await this.compose(['up', '--detach', '--remove-orphans'])
    } catch (error) { throw error.code === 'toolFailed' ? new Stop('startFailed') : error }
  }

  /** Signs in to Cloudflare and creates a D1 database plus a key that can only use D1. */
  async createD1(ui, chooseAccount) {
    const { state, secrets } = this.store
    if (state.coreD1 && secrets.d1Token) return { ...state.coreD1, token: secrets.d1Token }
    const cf = async (args, options) => {
      const { stdout } = await this.run('cf', args, options)
      try {
        const value = JSON.parse(stdout)
        return value.result ?? value
      } catch { throw new Stop('d1Refused') }
    }
    try {
      const { stdout } = await this.run('cf', ['auth', 'whoami', '--json'], { allowFailure: true })
      if (!/"authenticated":\s*true/.test(stdout)) {
        let shown = false
        await this.run('cf', ['auth', 'login'], { onOutput(text) {
          const url = text.match(/https:\/\/dash\.cloudflare\.com\/\S+/)?.[0]
          if (!url || shown) return
          shown = true
          ui.browser({ service: 'cloudflare', url, opened: true })
        } })
      }
      const accountId = state.coreD1?.accountId ?? await chooseAccount(await cf(['accounts', 'list', '--per-page', '50']))
      const env = { CLOUDFLARE_ACCOUNT_ID: accountId }
      const id = state.coreD1?.id ?? (await cf(['d1', 'create', '--name', 'blasto-core'], { env })).uuid
      this.store.update({ coreD1: { accountId, id } })
      const groups = await cf(['user', 'tokens', 'permission-groups', 'list'])
      const group = groups.find(({ name }) => name === 'D1 Write')
      const policy = [{ effect: 'allow', permission_groups: [{ id: group.id }],
        resources: { ['com.cloudflare.api.account.' + accountId]: '*' } }]
      const { value } = await cf(['user', 'tokens', 'create', '--name', 'Blasto Core D1', '--policies', JSON.stringify(policy)])
      if (!value) throw new Stop('d1Refused')
      return { accountId, id, token: this.store.secret('d1Token', () => value) }
    } catch (error) {
      if (error instanceof Stop && error.code !== 'toolFailed') throw error
      throw new Stop('d1Refused')
    }
  }
}

module.exports = { OnPremise }
