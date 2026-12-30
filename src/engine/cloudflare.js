const fs = require('node:fs')
const dns = require('node:dns/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { ask, write, strings } = require('../blasto-runtime')
const { Stop } = require('./stop')
const { writePrivate } = require('./store')
const { hostnames, workerName, companions } = require('./services')

const api = 'https://api.cloudflare.com/client/v4'
const link = /https:\/\/dash\.cloudflare\.com\/\S+/

async function authoritative(servers) {
  const resolver = new dns.Resolver({ timeout: 3000, tries: 2 })
  const found = await Promise.allSettled(servers.map(name => dns.resolve4(name)))
  const addresses = found.flatMap(result => result.status === 'fulfilled' ? result.value : [])
  if (addresses.length) resolver.setServers(addresses)
  return resolver
}

const raw = values => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)
  .map(([name, value]) => [name, JSON.stringify(value)]))

/** Everything a prebuilt Worker needs. blasto/cloudflare.blasto decides. The settings of its package travel as JSON texts. */
function workerConfig({ id, accountId, variant, dir, database, databaseId, vars, r2, fileServers, sendEmail }) {
  const { compatibility_date, compatibility_flags = [], observability, durable_objects, migrations, rules, ai, assets, vars: own } = variant.config
  return ask('make.worker', {
    id, accountId, main: path.join(dir, variant.dir, variant.main), baseDir: path.join(dir, variant.dir),
    database, databaseId: databaseId ?? '', r2: r2 ?? '', flags: compatibility_flags, vars: strings(vars), configVars: raw(own ?? {}),
    config: raw({ compatibility_date, observability, durable_objects, migrations, rules, ai,
      assets: assets && { ...assets, directory: path.join(dir, assets.directory) } }),
    fileServers: Boolean(fileServers), sendEmail: Boolean(sendEmail),
  })
}

const companionConfig = ({ id, accountId, main, vars, r2, nodes }) =>
  ask('make.companion', { id, accountId, main, baseDir: path.dirname(main), vars: strings(vars), r2: r2 ?? '', nodes: nodes ?? [] })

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

  async credential() {
    if (!this.cached || this.cached.until < Date.now()) {
      const { stdout } = await this.run('wrangler', ['auth', 'token', '--json'])
      const value = JSON.parse(stdout)
      const secret = write('text.signInSecret', strings({ kind: value.type ?? '', token: value.token ?? '', key: value.key ?? '' }))
      this.remember(secret)
      this.cached = { type: value.type ?? '', secret, until: Date.now() + 5 * 60000 }
    }
    return this.cached
  }

  async token() {
    return (await this.credential()).secret
  }

  /**
   * A Cloudflare credential that Core can keep. A Wrangler browser sign-in expires, so this mints a lasting token.
   * Returns nothing when Cloudflare will not create one. The stack install still finishes.
   */
  async lastingAccess(ui, accountId, scopes) {
    let credential
    try { credential = await this.credential() } catch { return null }
    if (write('text.lastingSignIn', credential.type) === 'true') return credential.secret || null
    try {
      const minted = await this.mintToken(accountId, scopes)
      if (minted) return minted
    } catch { /* The browser sign-in cannot create tokens. */ }
    try { return await this.mintWithCf(ui, accountId, scopes) } catch { return null }
  }

  async mintToken(accountId, scopes) {
    const groups = await this.all('/user/tokens/permission_groups')
    const policies = write('make.tokenPolicies', {
      accountId, scopes, ids: groups.map(group => group.id), names: groups.map(group => group.name),
    })
    if (!policies) return null
    const created = await this.api('POST', '/user/tokens', { name: write('text.tokenName'), policies: JSON.parse(policies) })
    if (!created?.value) return null
    this.remember(created.value)
    return created.value
  }

  async mintWithCf(ui, accountId, scopes) {
    const cf = async (args, options) => {
      const { stdout } = await this.run('cf', args, options)
      const value = JSON.parse(stdout)
      return value.result ?? value
    }
    const { stdout } = await this.run('cf', ['auth', 'whoami', '--json'], { allowFailure: true })
    if (!/"authenticated":\s*true/.test(stdout)) {
      let shown = false
      ui.browser({ service: 'cloudflare', opened: true })
      await this.run('cf', ['auth', 'login'], { onOutput(text) {
        const url = text.match(link)?.[0]
        if (!url || shown) return
        shown = true
        ui.browser({ service: 'cloudflare', url, opened: true })
      } })
    }
    const groups = await cf(['user', 'tokens', 'permission-groups', 'list'])
    const policies = write('make.tokenPolicies', {
      accountId, scopes, ids: groups.map(group => group.id), names: groups.map(group => group.name),
    })
    if (!policies) return null
    const created = await cf(['user', 'tokens', 'create', '--name', write('text.tokenName'), '--policies', policies])
    if (!created?.value) return null
    this.remember(created.value)
    return created.value
  }

  async api(method, route, body, { page = false, token } = {}) {
    let response, result
    try {
      response = await this.fetch(api + route, {
        method, signal: AbortSignal.timeout(60000),
        headers: { Authorization: 'Bearer ' + (token ?? await this.token()), 'Content-Type': 'application/json' },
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

  /** True when this sign-in can read the route. A refusal is not an install problem. */
  async allows(route) {
    try { await this.api('GET', route); return true } catch { return false }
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
    const wildcard = (await lookup('blasto-check-' + crypto.randomBytes(4).toString('hex') + '.' + domain)).join()
    const answers = await Promise.all(Object.values(hosts).map(lookup))
    return ask('judge.taken', { name: wildcard, items: answers.map(answer => answer.join()) })
  }

  /** Finds the zone for a domain and a free address for every app under it. Existing addresses are never replaced. */
  async plan(accountId, domain) {
    const zones = await this.domains(accountId)
    const closest = write('judge.zone', { name: domain, values: Object.fromEntries(zones.map(({ id, name }) => [id, name])) })
    const zone = zones.find(({ id }) => id === closest)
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
    const conflict = ask('make.reserved', { items: ids }).find(name => existing.has(name) && !deployed[name])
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
      if (ask('judge.tables', { name: app, items: names })) return
    }
    throw new Stop('databaseIncomplete', { app })
  }

  /** The point in the history of a D1 database that it can be brought back to. */
  async bookmarkD1(accountId, id, options) {
    return (await this.api('GET', `/accounts/${accountId}/d1/database/${id}/time_travel/bookmark`, undefined, options)).bookmark
  }

  restoreD1(accountId, id, bookmark, options) {
    return this.api('POST', `/accounts/${accountId}/d1/database/${id}/time_travel/restore?bookmark=${encodeURIComponent(bookmark)}`,
      undefined, options)
  }

  /** The version of a Worker that answers now. Installs never split traffic, so there is one. */
  async liveVersion(accountId, name) {
    const { deployments = [] } = await this.api('GET', `/accounts/${accountId}/workers/scripts/${name}/deployments`)
    return deployments[0]?.versions?.[0]?.version_id
  }

  /** Goes back to an uploaded version with the settings and secrets that it had. */
  rollBack(accountId, name, version) {
    // Without force Cloudflare asks a person to confirm that a secret has changed.
    return this.api('POST', `/accounts/${accountId}/workers/scripts/${name}/deployments?force=true`,
      { strategy: 'percentage', versions: [{ version_id: version, percentage: 100 }] })
  }

  /** Creates a Hyperdrive configuration, or replaces the one with the given ID, and returns its ID. */
  async saveHyperdrive(accountId, name, { host, port, user, password, database }, id) {
    const route = `/accounts/${accountId}/hyperdrive/configs`
    const saved = await this.api(id ? 'PUT' : 'POST', id ? route + '/' + id : route,
      ask('make.hyperdrive', { name, values: strings({ host, port, user, password, database }) }))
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

  /** The last change of the storage classes that a Worker went through. Wrangler reads it from the same place. */
  async storageTag(accountId, name) {
    const { default_environment } = await this.api('GET', `/accounts/${accountId}/workers/services/${name}`)
    return default_environment?.script?.migration_tag ?? ''
  }

  /** The names of the secrets of a Worker this installer uploaded before. Cloudflare never returns their values. */
  async secretNames(accountId, id) {
    const name = workerName(id), scripts = `/accounts/${accountId}/workers/scripts`
    if (!this.store.state.deployed?.[name] || !(await this.api('GET', scripts)).some(script => script.id === name)) return []
    return (await this.api('GET', `${scripts}/${name}/secrets`)).map(secret => secret.name)
  }

  /** A setting of a Worker that runs now. Empty when it has none, and undefined when there is no such Worker. */
  async setting(accountId, id, wanted) {
    const name = workerName(id), scripts = `/accounts/${accountId}/workers/scripts`
    if (!this.store.state.deployed?.[name] || !(await this.api('GET', scripts)).some(script => script.id === name)) return
    const { bindings } = await this.api('GET', `${scripts}/${name}/settings`)
    return bindings?.find(({ type, name }) => type === 'plain_text' && name === wanted)?.text ?? (bindings && '')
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

  /** Connects the address. It may move between the Workers of this install, and `moving` hears first which one had it. */
  async attach(accountId, id, hostname, zoneId, moving) {
    const base = `/accounts/${accountId}/workers/scripts/${workerName(id)}/domains`
    const changes = await this.api('POST', base + '/changeset?replace_state=true', [{ hostname, zone_id: zoneId }])
    const moves = (changes.updated ?? []).filter(row => row.modified)
    const taken = () => new Stop('addressesTaken', { domain: hostname })
    const change = write('judge.move', { blocked: Boolean(changes.conflicting?.length || changes.removed?.length), moves: moves.map(row => row.id ?? '') })
    if (change === 'taken') throw taken()
    if (change === 'owner') {
      const current = await this.api('GET', `/accounts/${accountId}/workers/domains/records/${moves[0].id}`)
      const saved = strings({ hostname: current.hostname, zone_id: current.zone_id })
      const created = this.store.state.deployed?.[current.service] === true
      if (!ask('judge.ownAddress', { saved, chosen: strings({ hostname, zone: zoneId, created }) })) throw taken()
      moving?.(current.service.slice(workerName('').length))
    }
    await this.api('PUT', base + '/records', ask('ask.address', strings({ hostname, zone: zoneId, moved: change === 'owner' })))
  }
}

module.exports = { Cloudflare, workerConfig, companionConfig }
