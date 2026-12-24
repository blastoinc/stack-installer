const fs = require('node:fs')
const dns = require('node:dns/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { Stop } = require('./stop')
const { writePrivate } = require('./store')
const { hostnames, workerName, companions, d1Tables } = require('./services')

const api = 'https://api.cloudflare.com/client/v4'
const link = /https:\/\/dash\.cloudflare\.com\/\S+/

async function authoritative(servers) {
  const resolver = new dns.Resolver({ timeout: 3000, tries: 2 })
  const found = await Promise.allSettled(servers.map(name => dns.resolve4(name)))
  const addresses = found.flatMap(result => result.status === 'fulfilled' ? result.value : [])
  if (addresses.length) resolver.setServers(addresses)
  return resolver
}

/** Everything a prebuilt Worker needs. Account, database and addresses are added at install time. */
function workerConfig({ id, accountId, variant, dir, database, databaseId, vars, r2, fileServers, sendEmail }) {
  const { config } = variant
  return {
    name: workerName(id),
    account_id: accountId,
    main: path.join(dir, variant.dir, variant.main),
    base_dir: path.join(dir, variant.dir),
    no_bundle: true,
    find_additional_modules: true,
    workers_dev: false,
    preview_urls: false,
    upload_source_maps: false,
    compatibility_date: config.compatibility_date,
    // Apps call each other on public addresses in the same zone.
    compatibility_flags: [...new Set([...config.compatibility_flags ?? [], 'global_fetch_strictly_public'])],
    observability: config.observability,
    durable_objects: config.durable_objects,
    migrations: config.migrations,
    ...(config.rules?.length && { rules: config.rules }),
    ...(config.assets && { assets: { ...config.assets, directory: path.join(dir, config.assets.directory) } }),
    vars: { ...config.vars, ...vars },
    ...(sendEmail && { send_email: [{ name: 'EMAIL' }] }),
    // Apps ask Core about sign-ins over a service binding. It leads to core-safety, the only Worker that may reach Core.
    ...(id !== 'core' && id !== 'core-safety' && { services: [{ binding: 'CORE', service: workerName('core-safety') }] }),
    ...(id === 'core-safety'
      ? { services: [{ binding: 'CORE_SERVICE', service: workerName('core') }], ai: config.ai ?? { binding: 'AI' } }
      : database === 'd1'
      ? { d1_databases: [{ binding: 'DB', database_name: workerName(id), database_id: databaseId }] }
      : { hyperdrive: [{ binding: 'HYPERDRIVE', id: databaseId }] }),
    ...(r2 && id !== 'core-safety' && { r2_buckets: [{ binding: 'R2_BUCKET', bucket_name: r2 }] }),
    ...(fileServers && id !== 'core-safety' && { services: [
      ...(id !== 'core' ? [{ binding: 'CORE', service: workerName('core-safety') }] : []),
      { binding: 'FILE_SERVER', service: workerName('file-server') },
    ] }),
  }
}

// Settings that only one companion needs.
const companionSettings = {
  'vibe-heartbeat': {
    triggers: { crons: ['* * * * *'] },
    services: [{ binding: 'VIBE', service: workerName('vibe') }],
  },
}

function companionConfig({ id, accountId, main, vars, r2, nodes }) {
  return {
    name: workerName(id),
    account_id: accountId,
    main,
    base_dir: path.dirname(main),
    no_bundle: true,
    workers_dev: false,
    preview_urls: false,
    upload_source_maps: false,
    compatibility_date: '2026-05-01',
    compatibility_flags: ['global_fetch_strictly_public'],
    observability: { enabled: true },
    vars,
    ...companionSettings[id],
    ...(r2 && { r2_buckets: [{ binding: 'R2_BUCKET', bucket_name: r2 }] }),
    ...(nodes && { services: nodes.map((name, index) => ({ binding: 'FILE_SERVER_' + (index + 1), service: workerName(name) })) }),
  }
}

class Cloudflare {
  constructor({ run, fetch = globalThis.fetch, store, resolverFor = authoritative, remember = () => {}, sleep, signal }) {
    this.run = run
    this.fetch = fetch
    this.store = store
    this.resolverFor = resolverFor
    this.remember = remember
    this.sleep = sleep
    this.signal = signal
  }

  async status() {
    const { code, stdout } = await this.run('wrangler', ['whoami', '--json'], { allowFailure: true })
    let user
    try { user = JSON.parse(stdout) } catch { return null }
    return !code && user.loggedIn ? { email: user.email, accounts: user.accounts ?? [] } : null
  }

  async signIn(ui, { change = false } = {}) {
    if (change) await this.run('wrangler', ['logout'], { allowFailure: true })
    const current = await this.status()
    if (current?.accounts.length) return current
    let shown = false
    ui.browser({ service: 'cloudflare', opened: true })
    const { code } = await this.run('wrangler', ['login'], { allowFailure: true, onOutput(text) {
      const url = text.match(link)?.[0]
      if (url && !shown) {
        shown = true
        // Wrangler opens the page itself. This is the fallback link.
        ui.browser({ service: 'cloudflare', url, opened: true })
      }
    } })
    const user = code ? null : await this.status()
    if (!user) throw new Stop('cloudflareSignIn')
    if (!user.accounts.length) throw new Stop('cloudflareNoAccount')
    return user
  }

  async token() {
    if (!this.cached || this.cached.until < Date.now()) {
      const { stdout } = await this.run('wrangler', ['auth', 'token', '--json'])
      const { token } = JSON.parse(stdout)
      this.remember(token)
      this.cached = { token, until: Date.now() + 5 * 60000 }
    }
    return this.cached.token
  }

  async api(method, route, body, { page = false } = {}) {
    let response, result
    try {
      response = await this.fetch(api + route, {
        method, signal: AbortSignal.timeout(60000),
        headers: { Authorization: 'Bearer ' + await this.token(), 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      })
      result = await response.json()
    } catch (error) {
      if (error instanceof Stop) throw error
      throw new Stop('cloudflareOffline')
    }
    if (!result.success) {
      const { code = response.status, message = '' } = result.errors?.[0] ?? {}
      throw new Stop('cloudflareRefused', { reason: `${message} (${code})`, number: code })
    }
    return page ? result : result.result
  }

  async all(route) {
    const rows = []
    for (let page = 1; ; page++) {
      const { result, result_info } = await this.api('GET', route + (route.includes('?') ? '&' : '?') + `per_page=50&page=${page}`,
        undefined, { page: true })
      rows.push(...result)
      if (!result.length || page >= (result_info?.total_pages ?? 1)) return rows
    }
  }

  async domains(accountId) {
    const zones = await this.all(`/zones?account.id=${accountId}&status=active`)
    return zones.map(({ id, name, name_servers = [] }) => ({ id, name, servers: name_servers }))
  }

  async taken(hosts, servers) {
    // Ask the domain's own name servers. Asking the usual resolver would make it remember
    // "no such address" for a while, and the new apps would look offline.
    const resolver = await this.resolverFor(servers)
    const lookup = async host => {
      const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host), resolver.resolveCname(host)])
      return results.flatMap(result => result.status === 'fulfilled' ? result.value : []).sort()
    }
    const domain = Object.values(hosts)[0].split('.').slice(1).join('.')
    // A wildcard record answers for every name, which is not a conflict.
    const wildcard = (await lookup('blasto-check-' + crypto.randomBytes(4).toString('hex') + '.' + domain)).join()
    const answers = await Promise.all(Object.values(hosts).map(lookup))
    return answers.some(answer => answer.length && answer.join() !== wildcard)
  }

  /** Finds the zone for a domain and six free addresses under it. Existing addresses are never replaced. */
  async plan(accountId, domain) {
    const zone = (await this.domains(accountId))
      .filter(({ name }) => domain === name || domain.endsWith('.' + name))
      .sort((a, b) => b.name.length - a.name.length)[0]
    if (!zone) throw new Stop('domainNotInCloudflare', { domain })
    if (this.store.state.hosts && this.store.state.domain === domain) return { zoneId: zone.id, hosts: this.store.state.hosts }
    for (const prefix of ['', 'blasto-']) {
      const hosts = hostnames(domain, prefix)
      if (!await this.taken(hosts, zone.servers)) return { zoneId: zone.id, hosts }
    }
    throw new Stop('addressesTaken', { domain })
  }

  /** Stops before anything is created if another project already uses one of the app names. */
  async checkWorkers(accountId, ids) {
    const existing = new Set((await this.api('GET', `/accounts/${accountId}/workers/scripts`)).map(({ id }) => id))
    const deployed = this.store.state.deployed ?? {}
    const conflict = [...ids, ...companions.map(({ id }) => id), 'file-server', 'file-server-1', 'file-server-2', 'file-server-3',
      'file-server-4', 'file-server-5', 'file-server-6', 'file-server-7', 'file-server-8'].map(workerName)
      .find(name => existing.has(name) && !deployed[name])
    if (conflict) throw new Stop('appExists', { name: conflict })
  }

  async createR2(accountId, name) {
    const saved = this.store.state.r2
    if (saved) return saved
    try { await this.api('POST', `/accounts/${accountId}/r2/buckets`, { name }) }
    catch (error) { if (error.vars?.number !== 10004) throw error }
    this.store.update({ r2: name })
    return name
  }

  async createD1(accountId, name) {
    const saved = this.store.state.d1?.[name]
    if (saved) return saved
    const { uuid } = await this.api('POST', `/accounts/${accountId}/d1/database`, { name })
    this.store.update({ d1: { ...this.store.state.d1, [name]: uuid } })
    return uuid
  }

  queryD1(accountId, id, sql) {
    return this.api('POST', `/accounts/${accountId}/d1/database/${id}/query`, { sql })
  }

  /** Makes sure an app has created its tables. An app may save a moment after it has answered. */
  async verifyD1(accountId, app, id) {
    for (let attempt = 0; attempt < 12; attempt++) {
      if (attempt) await this.sleep(5000)
      if (this.signal?.aborted) throw new Stop('cancelled')
      const [{ results = [] } = {}] = await this.queryD1(accountId, id, "SELECT name FROM sqlite_master WHERE type = 'table'")
      const names = results.map(({ name }) => name)
      if (d1Tables[app].every(table => names.some(name => table.startsWith('_') ? name.endsWith(table) : name === table))) return
    }
    throw new Stop('databaseIncomplete', { app })
  }

  /** Creates a Hyperdrive configuration, or replaces the one with the given ID, and returns its ID. */
  async saveHyperdrive(accountId, name, { host, port = 3306, user, password, database }, id) {
    const route = `/accounts/${accountId}/hyperdrive/configs`
    const saved = await this.api(id ? 'PUT' : 'POST', id ? route + '/' + id : route, {
      name, origin: { scheme: 'mysql', host, port, user, password, database },
      // The apps read their own writes, so cached answers would be wrong.
      caching: { disabled: true },
    })
    return id ?? saved.id
  }

  /** Uploads one app. Secrets travel in a private temporary file, never in arguments. */
  async deploy({ id, accountId, pack, database, databaseId, settings, r2, fileServers }) {
    const variant = pack.manifest.variants[database]
    if (!variant) throw new Stop('packageMissing', { app: id })
    const config = workerConfig({ id, accountId, variant, dir: pack.dir, database, databaseId, vars: settings.vars, r2, fileServers,
      sendEmail: settings.sendEmail })
    await this.upload(id, id, config, settings.secrets)
  }

  /** Uploads one of the small Workers in the workers folder. Wrangler cannot read inside the packaged app, so it gets a copy. */
  async deployCompanion({ id, accountId, settings, r2, nodes, module = id }) {
    // Wrangler uploads every module next to the main one, so each has its own folder.
    const main = this.store.path('deploy', id, 'index.mjs')
    writePrivate(main, fs.readFileSync(path.join(__dirname, 'workers', module + '.mjs'), 'utf8'))
    const config = companionConfig({ id, accountId, main, vars: settings.vars, r2, nodes })
    const owner = companions.find(companion => companion.id === module || companion.id === id)?.app ?? 'core'
    await this.upload(id, owner, config, settings.secrets)
  }

  /** Removes a Worker that only earlier installer versions used, with its routes. Others are left alone. */
  async retire(accountId, id, zoneId) {
    const name = workerName(id), { [name]: created, ...deployed } = this.store.state.deployed ?? {}
    if (!created) return
    const routes = `/zones/${zoneId}/workers/routes`, scripts = `/accounts/${accountId}/workers/scripts`
    for (const route of await this.api('GET', routes))
      if (route.script === name) await this.api('DELETE', routes + '/' + route.id)
    // Its upload may have failed. Cloudflare needs force to delete a Worker together with its storage.
    if ((await this.api('GET', scripts)).some(script => script.id === name)) await this.api('DELETE', `${scripts}/${name}?force=true`)
    this.store.update({ deployed })
  }

  async upload(id, app, config, secrets) {
    const configFile = this.store.path('deploy', id + '.json')
    const secretsFile = this.store.path('deploy', id + '.secrets.json')
    writePrivate(configFile, JSON.stringify(config, null, 2))
    writePrivate(secretsFile, JSON.stringify(secrets))
    // checkWorkers found the name free. Record it first so that a half-finished upload can be repeated.
    this.store.update({ deployed: { ...this.store.state.deployed, [config.name]: true } })
    try {
      await this.run('wrangler', ['deploy', '--config', configFile, '--secrets-file', secretsFile], { cwd: this.store.path('deploy') })
    } catch (error) {
      throw error.code === 'toolFailed' ? new Stop('uploadFailed', { app }) : error
    } finally { fs.rmSync(secretsFile, { force: true }) }
  }

  /** Only transfer the installer's original Core hostname from its own Core Worker. */
  async attach(accountId, id, hostname, zoneId, { migrateCore = false } = {}) {
    const base = `/accounts/${accountId}/workers/scripts/${workerName(id)}/domains`
    const origins = [{ hostname, zone_id: zoneId }]
    const changes = await this.api('POST', base + '/changeset?replace_state=true', origins)
    const moves = (changes.updated ?? []).filter(row => row.modified)
    const taken = () => new Stop('addressesTaken', { domain: hostname })
    if (changes.conflicting?.length || changes.removed?.length) throw taken()
    if (moves.length) {
      if (!migrateCore || id !== 'core-safety' || moves.length !== 1 || !moves[0].id) throw taken()
      const current = await this.api('GET', `/accounts/${accountId}/workers/domains/records/${moves[0].id}`)
      if (current.service !== workerName('core') || current.hostname !== hostname || current.zone_id !== zoneId) throw taken()
    }
    await this.api('PUT', base + '/records', { override_scope: true, override_existing_origin: moves.length === 1,
      override_existing_dns_record: false, origins })
  }
}

module.exports = { Cloudflare, workerConfig, companionConfig }
