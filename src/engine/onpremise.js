const dns = require('node:dns/promises')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { Duplex } = require('node:stream')
const { ask, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')
const { writePrivate } = require('./store')
const { toolEnv } = require('./run')
const { composeFile, caddyfile, initSql } = require('./compose')
const { hostnames, databases, dockerHost } = require('./services')
const { template } = require('./email')
const { prepareConnectorKey } = require('./connectors')

const portInUse = (port, host) => new Promise(resolve => {
  const server = net.createServer()
  // Low ports may need administrator rights here. Docker has them, so only a real conflict counts.
  server.once('error', error => resolve(error.code === 'EADDRINUSE'))
  server.listen(port, host, () => server.close(() => resolve(false)))
})

/** Opens a connection from inside Docker. Errors only close the stream, because the driver reports a lost connection. */
function dialFromDocker(host, port) {
  const child = spawn('docker', ['run', '--rm', '-i', '--init', '--add-host', dockerHost + ':host-gateway', 'caddy:2',
    'nc', '-w', '15', host, String(port)], { stdio: ['pipe', 'pipe', 'ignore'], env: toolEnv(), windowsHide: true })
  const ended = new Promise(resolve => child.on('close', resolve).on('error', resolve))
  const stream = new Duplex({
    read() { child.stdout.resume() },
    write(chunk, encoding, done) { child.stdin.write(chunk, () => done()) },
    final(done) { child.stdin.end(); done() },
    // Closing at once would hide why TLS gave up, because the driver would first notice the lost connection.
    destroy(error, done) { child.kill(); ended.then(() => done()) },
  })
  child.stdout.on('data', chunk => { if (!stream.push(chunk)) child.stdout.pause() })
  child.stdin.on('error', () => {})
  ended.then(() => stream.destroy())
  return stream
}

class OnPremise {
  constructor({ run, fetch = globalThis.fetch, store, resolver, busy = portInUse, dial = dialFromDocker, remember = () => {} }) {
    this.run = run
    this.dial = dial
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

  /** Downloads the image that `dial` uses, so that the download does not count as waiting for the server. */
  async prepareDial() {
    await this.checkDocker()
    try { await this.run('docker', ['run', '--rm', 'caddy:2', 'true']) } catch (error) {
      throw error.code === 'toolFailed' ? new Stop('downloadFailed') : error
    }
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
      const { pointed, type } = ask('judge.pointed', { name: address, items: answers.map(list => list.join(' ')) })
      if (!pointed) throw new Stop('domainNotPointed', { domain, address, type })
    }
    if (!this.store.state.started) {
      for (const port of ask('text.ports', hosts ? 'hosted' : ''))
        if (await this.busy(port, hosts ? '0.0.0.0' : '127.0.0.1')) throw new Stop('portBusy', { port })
    }
    return hosts
  }

  /** Settings that only the environment of the install had, read back from the apps that run now. */
  installedKeys(names) {
    const file = this.store.path('server', 'compose.json')
    if (!fs.existsSync(file)) return {}
    const { environment = {} } = JSON.parse(fs.readFileSync(file, 'utf8')).services.core
    // Compose files write every $ twice.
    const keys = names.filter(name => environment[name]).map(name => [name, environment[name].replaceAll('$$', '$')])
    for (const [, value] of keys) this.remember(value)
    return Object.fromEntries(keys)
  }

  /** One setting of the Core that runs now: '' when it has none, and undefined when there is no Core yet. */
  setting(name) {
    if (fs.existsSync(this.store.path('server', 'compose.json'))) return this.installedKeys([name])[name] ?? ''
  }

  compose(args, options, file = this.store.path('server', 'compose.json')) {
    return this.run('docker', ['compose', '--file', file, ...args], options)
  }

  async start({ images, tenant, hosts, urls, email, password, d1, mysql, storage, delivery, accountId, aiKeys, before }) {
    prepareConnectorKey(this.store)
    const secret = name => this.store.secret(name)
    if (!this.store.secrets.vibeHash) {
      const { stdout } = await this.run('docker', ['run', '--rm', '-i', 'caddy:2', 'caddy', 'hash-password'], { input: password + '\n' })
      const hash = stdout.match(/\$2[aby]\$\S+/)?.[0]
      if (!hash) throw new Stop('toolFailed', { tool: 'docker' })
      this.store.secret('vibeHash', () => hash)
    }
    const compose = composeFile({ images, tenant, hosts, urls, secret, d1, mysql, storage, email: delivery, accountId, aiKeys })
    if (before) {
      // The running files stay as they are until every image is here and the backup is complete.
      const next = this.store.path('next.json')
      writePrivate(next, compose)
      try { await this.pull(next) } finally { fs.rmSync(next, { force: true }) }
      await before()
    }
    writePrivate(this.store.path('server', 'compose.json'), compose)
    writePrivate(this.store.path('server', 'email.env.example'), template(delivery))
    writePrivate(this.store.path('server', 'Caddyfile'), caddyfile({ hosts, email, passwordHash: this.store.secrets.vibeHash, storage }))
    // Containers read these as another user. They hold no secrets.
    const publish = (name, text) => {
      const file = this.store.path('server', name)
      fs.writeFileSync(file, text)
      fs.chmodSync(file, 0o644)
    }
    if (!mysql) publish('init.sql', initSql())
    if (mysql?.ca) publish('mysql-ca.pem', mysql.ca)
    if (!before) await this.pull()
    this.store.update({ started: true })
    await this.up()
  }

  /** The images are public, so Docker needs no sign-in for them. */
  async pull(file) {
    try {
      await this.compose(['pull', '--quiet'], undefined, file)
    } catch (error) {
      throw error.code === 'toolFailed' ? new Stop('downloadFailed') : error
    }
  }

  async up() {
    try {
      await this.compose(['up', '--detach', '--remove-orphans'])
    } catch (error) { throw error.code === 'toolFailed' ? new Stop('startFailed') : error }
  }

  stop() { return this.compose(['stop']) }

  /** The files that the containers are started with. Containers read some of them as another user, so the modes stay. */
  copyFiles(from, to) {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 })
    for (const name of fs.readdirSync(from)) {
      const file = path.join(to, name)
      fs.copyFileSync(path.join(from, name), file)
      fs.chmodSync(file, fs.statSync(path.join(from, name)).mode)
    }
  }

  /** Stops the apps and copies the volumes with their data. They are not running then, so the copies belong together. */
  async saveVolumes(dir) {
    this.copyFiles(this.store.path('server'), path.join(dir, 'server'))
    const { name, volumes } = JSON.parse(fs.readFileSync(path.join(dir, 'server', 'compose.json'), 'utf8'))
    const names = ask('judge.volumes', { items: Object.keys(volumes), databases: true }).map(volume => name + '_' + volume)
    await this.stop()
    for (const volume of names) await this.copyVolume(volume, dir, ['tar', '-C', '/data', '-cf', `/backup/${volume}.tar`, '.'], true)
    return names
  }

  /** Asked before anything is replaced, so that a missing copy never leaves half of the old data. */
  hasVolumes(dir, names) { return names.every(volume => fs.existsSync(path.join(dir, volume + '.tar'))) }

  async loadVolumes(dir, names) {
    for (const volume of names)
      await this.copyVolume(volume, dir, ['sh', '-c', `find /data -mindepth 1 -delete && tar -C /data -xf /backup/${volume}.tar`])
  }

  /** Copies the databases of the apps, but not the other ones in the same MySQL. Runs while the apps are stopped. */
  async saveDatabases(dir, file) {
    await this.mysql(dir, ['mysqldump', '--host=mysql', '--user=blasto', '--single-transaction', '--no-tablespaces', '--set-gtid-purged=OFF',
      '--hex-blob', '--add-drop-database', '--result-file=/backup/' + file, '--databases', ...databases])
  }

  /** Replaces each database of the apps with its copy. */
  async loadDatabases(dir, file) { await this.mysql(dir, ['sh', '-c', 'exec mysql --host=mysql --user=blasto < /backup/' + file]) }

  /** Runs a program of MySQL next to the database of the stack, which starts without the apps. */
  async mysql(dir, command) {
    await this.compose(['up', '--detach', '--no-recreate', '--wait', 'mysql'])
    const { name, services } = JSON.parse(fs.readFileSync(this.store.path('server', 'compose.json'), 'utf8'))
    await this.run('docker', ['run', '--rm', '--network', name + '_default', '--env', 'MYSQL_PWD',
      '--mount', `type=bind,source=${dir},target=/backup`, services.mysql.image, ...command], { env: { MYSQL_PWD: this.store.secret('mysql') } })
  }

  copyVolume(volume, dir, command, save = false) {
    return this.run('docker', ['run', '--rm', '--network', 'none',
      '--mount', `type=volume,source=${volume},target=/data${save ? ',readonly' : ''}`,
      '--mount', `type=bind,source=${dir},target=/backup${save ? '' : ',readonly'}`, 'caddy:2', ...command])
  }

  /** Starts the containers again with the files from a backup. */
  async startSaved(dir) {
    this.copyFiles(path.join(dir, 'server'), this.store.path('server'))
    await this.up()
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
      const group = groups.find(({ name }) => name === constants().d1Permission)
      const policy = ask('ask.d1Policy', { account: accountId, group: group.id })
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
