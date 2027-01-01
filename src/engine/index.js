const fs = require('node:fs')
const { ask, write, strings, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')
const { Store, readablePassword, writePrivate } = require('./store')
const { createRunner, aiKeyNames } = require('./run')
const { Cloudflare } = require('./cloudflare')
const { PlanetScale } = require('./planetscale')
const { OwnMysql, cloudflareProblem } = require('./mysql')
const { OnPremise } = require('./onpremise')
const { Owners, basicAuth } = require('./owners')
const { unpackPackage } = require('./packages')
const { retired, services, publicUrls, workerSettings, workerName, ssoApps } = require('./services')
const { storages, installDefaults, chosenStorage: storageFor, normalizeStorage, prepareLocalDir, r2Bucket, fileServerIds } = require('./storage')
const { currentRelease, trustedRelease } = require('./release')
const { Updates } = require('./update')
const { Email, providers, publicEmail, template } = require('./email')
const { wantsConnectCore, prepareConnectorKey, connectCloudflareToCore } = require('./connectors')

const { targets, databases, artifacts: workers, releaseKey: pinnedKey, cloudNames } = constants()
const emailProviders = providers
const ids = services.map(({ id }) => id)

/** What may not change once something was created. Installs from before the storage choice use the local disk. */
const comparable = ({ target, accountId, domain, database, ...files }) =>
  strings({ target, accountId, domain, database, ...normalizeStorage(files) })

/** Accepts whatever people type or copy: capitals, https://, www. and a trailing path. */
function normalizeDomain(input) {
  let host = ''
  try { host = new URL('https://' + String(input).trim().replace(/^[a-z]+:\/\//i, '')).hostname } catch { /* reported below */ }
  return ask('text.domain', host).domain
}

/**
 * The install itself, shared by the app and the command line.
 * `ui` has browser(details), choose(kind, options), confirm(kind, details) and step(id, status).
 */
class Installer {
  constructor({ ui, dir, env = process.env, fetch = globalThis.fetch, sleep, run, resolverFor, resolver, connect, busy, dial, lookup,
    releaseKey = pinnedKey, now } = {}) {
    this.ui = ui
    this.env = env
    this.store = new Store(dir)
    this.releaseKey = releaseKey
    this.resume()
    this.hidden = new Set()
    this.aiKeys = {}
    for (const name of aiKeyNames) {
      const key = env[name]?.trim()
      if (!key) continue
      this.aiKeys[name] = key
      this.hidden.add(key)
    }
    const remember = value => { if (value && String(value).length > 5) this.hidden.add(String(value)) }
    const redact = text => {
      // Longest first, so that a short value cannot break up a longer one and leave the rest readable.
      const values = [...this.hidden, ...Object.values(this.store.secrets)].sort((a, b) => b.length - a.length)
      for (const value of values) text = text.replaceAll(value, '[hidden]')
      return text
    }
    // Reads the current one, because going back after a stop starts a new one.
    const installer = this
    const signal = { get aborted() { return installer.abort.signal.aborted } }
    const pause = sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.sleep = pause
    const log = text => {
      fs.mkdirSync(this.store.dir, { recursive: true, mode: 0o700 })
      fs.appendFileSync(this.logFile, redact(text) + '\n', { mode: 0o600 })
    }
    this.log = log
    this.remember = remember
    const shared = { run: run ?? createRunner({ log, redact, signal: () => this.abort.signal }), fetch, store: this.store, remember }
    this.shared = shared
    this.cloudflare = new Cloudflare({ ...shared, resolverFor, sleep: pause, signal })
    this.planetscale = new PlanetScale({ ...shared, connect })
    this.onpremise = new OnPremise({ ...shared, resolver, busy, dial })
    // A password chosen by a person can be short, and addresses contain it in encoded form.
    const hide = password => { for (const value of [password, encodeURIComponent(password)]) this.hidden.add(value) }
    this.ownMysql = new OwnMysql({ store: this.store, log, hide, onpremise: this.onpremise, connect, lookup })
    this.email = new Email({ store: this.store, hide })
    this.owners = new Owners({ fetch, store: this.store, sleep: pause, signal })
    if (sleep) this.planetscale.sleep = sleep
    this.updates = new Updates(this, { releaseKey, now })
  }

  get logFile() { return this.store.path('install.log') }
  /** Choices of an install that already created something. A rerun continues with them. */
  get saved() {
    const { install, mysqlServer } = this.store.state
    return install ? { ...install, ...(install.database === 'own-mysql' && { mysql: mysqlServer }),
      email: publicEmail(this.email.current) ?? install.email ?? { provider: 'later' } } : null
  }
  /** Addresses and sign-in of a finished install. */
  get result() {
    const { result } = this.store.state
    return result ? { ...result, password: this.store.secrets.password } : null
  }

  cancel() { this.abort.abort() }
  resume() { this.abort = new AbortController() }

  /** What is installed, and what the last update can go back to. */
  get updateStatus() { return this.updates.status }
  /** Whether an update or a way back runs now. Closing the program then would leave it in the middle. */
  get updating() { return this.updates.changing === true }
  checkUpdate() { return this.updates.check() }
  async update(options) {
    const result = await this.updates.update(options)
    await this.tellCore()
    return result
  }

  async undo() {
    const result = await this.updates.undo()
    await this.tellCore()
    return result
  }

  /**
   * Tells Core which version is installed, so that its page can show it, and returns what Core wants done. Only the program in
   * the background acts on the answer. A Core that is away or too old for this is not a problem.
   */
  async tellCore(values = {}) {
    const { updateStatus: status, result } = this
    if (!status) return null
    const { installed, target, undo } = status
    try {
      const { status: code, data } = await this.owners.request(result.urls.core, '/api/update/stack/report', {
        body: { installed, target, undo: undo?.version ?? '', ...values }, authorization: 'Bearer ' + this.store.secret('coreToken') })
      return code < 300 ? data : null
    } catch (error) {
      this.log('Core: ' + error.message)
      return null
    }
  }

  updateSteps() { return ask('text.updateSteps', '') }
  undoSteps() { return ask('text.undoSteps', '') }

  /** The address of the person who owns the install and signs in with it. Empty until somebody has given one. */
  get owner() {
    const { email, result } = this.store.state
    return write('text.installOwner', strings({ noted: email, finished: result?.email, chosen: this.chosenOwner }))
  }

  /** Keeps the owner of a new install in memory. One that already created something keeps the owner that it has. */
  setOwner(email) {
    const { email: noted, result } = this.store.state
    this.chosenOwner = ask('text.newOwner', strings({ noted, finished: result?.email, typed: email })).email
    return { email: this.owner }
  }

  connectCloudflare(options) { return this.cloudflare.signIn(this.ui, options) }
  domains(accountId) { return this.cloudflare.domains(accountId) }

  /**
   * Tests the customer's own MySQL server for the "own-mysql" choice and keeps it for the install.
   * A rerun may leave out the details to use the saved ones. The password is never returned.
   */
  connectEmail(details = {}) {
    const target = details.target ?? this.saved?.target ?? 'on-premise'
    return this.email.save(details, { target, domain: details.domain ?? this.store.state.domain,
      ownerEmail: this.owner })
  }

  async connectMysql({ target, host, port, database, user, password }) {
    if (!targets.includes(target)) throw new Stop('choiceInvalid')
    const details = { host, port, database, user, password }
    for (const name of Object.keys(details)) if (details[name] === undefined) delete details[name]
    return this.ownMysql.test({ target, ...details })
  }

  /** The database, files and email a new install uses until someone changes them. */
  defaults(target) {
    if (!targets.includes(target)) throw new Stop('choiceInvalid')
    return installDefaults(target)
  }

  /** A chosen store stays. A new install uses the default for the place. An older install without a file choice keeps local disk. */
  chosenStorage(storage, target) {
    return storageFor({ storage, target, saved: this.saved?.storage, started: Boolean(this.saved) })
  }

  /** The choices of a finished install. The first versions had none for files and email, and get what a repair gives them. */
  completed(install) {
    const { target, domain, storage, storageDir, fileServers } = install
    if (!this.email.current) this.connectEmail({ provider: 'later', target, domain })
    return { ...install, ...normalizeStorage({ storage: this.chosenStorage(storage, target), storageDir, fileServers, target }),
      email: publicEmail(this.email.current) }
  }

  /** Checks a choice before the user confirms it and returns the addresses the apps will get. */

  async check({ target, accountId, domain, storage, fileServers }) {
    if (!targets.includes(target)) throw new Stop('choiceInvalid')
    if (domain) domain = normalizeDomain(domain)
    const files = normalizeStorage({ storage: this.chosenStorage(storage, target), fileServers, target })
    if (target === 'cloudflare') {
      if (!domain) throw new Stop('domainInvalid')
      const { hosts, zoneId } = await this.cloudflare.plan(accountId, domain)
      const extra = files.storage === 'node' ? ['file-server', ...fileServerIds(files.fileServers)] : []
      await this.cloudflare.checkWorkers(accountId, [...workers, ...extra])
      return { domain, hosts, zoneId, urls: publicUrls(hosts) }
    }
    await this.onpremise.checkDocker()
    const hosts = await this.onpremise.plan(domain)
    return { domain: domain || null, hosts, urls: publicUrls(hosts) }
  }

  steps(target) {
    return ask('text.steps', target)
  }

  async step(id, work) {
    this.ui.step(id, 'active')
    const value = await work()
    this.ui.step(id, 'done')
    return value
  }

  async install({ target, accountId, domain, database, storage, storageDir, fileServers, email: emailChoice, connectCore }) {
    ask('text.ownerNeeded', this.owner)
    database ??= this.defaults(target).database
    if (!databases.includes(database)) throw new Stop('choiceInvalid')
    const files = normalizeStorage({ storage: this.chosenStorage(storage, target), storageDir, fileServers, target })
    if (database === 'own-mysql' && this.ownMysql.current?.target !== target) await this.connectMysql({ target })
    const plan = await this.check({ target, accountId, domain, ...files })
    if (emailChoice) this.connectEmail({ ...emailChoice, target, domain: plan.domain })
    else if (!this.email.current) this.connectEmail({ provider: 'later', target, domain: plan.domain })
    const choice = { target, accountId: accountId ?? null, domain: plan.domain, database, ...files,
      connectCore: wantsConnectCore(target, connectCore) }
    if (this.saved && !ask('judge.sameInstall', { saved: comparable(this.saved), chosen: comparable(choice) }))
      throw new Stop('installDifferent')
    if (files.storage === 'local') prepareLocalDir(files.storageDir)
    choice.email = publicEmail(this.email.current) ?? { provider: 'later' }
    const release = await this.release(target)
    const result = await this.updates.install(() => {
      // Asked under the lock, because another program may have updated the stack while this one waited or downloaded.
      ask('judge.mayInstall', { version: this.store.state.result?.version ?? '', offered: String(release.version) })
      return this.apply(choice, release, undefined, plan)
    })
    await this.tellCore()
    return result
  }

  /** The current release, with only what Blasto signed. An install from a local file is the one that needs no signature. */
  async release(target, { update = false } = {}) {
    const { release, local } = await currentRelease({ fetch: this.shared.fetch, env: this.env })
    const checked = ask('judge.signatureNeeded', strings({ local, update })) ? trustedRelease(release, target, this.releaseKey, { local }) : release
    const parts = target === 'cloudflare' ? checked.packages : checked.images
    ask('judge.parts', { items: Object.keys(parts ?? {}).filter(id => parts[id]) })
    return checked
  }

  /**
   * The owner ID that an existing Core keeps its data under. It has to get exactly that one again, or it would not find the
   * data. Blasto chooses between the places that may know it. The running Core is only asked when there is no note.
   */
  async tenant(target, accountId) {
    const { tenant: noted, license } = this.store.state
    const running = noted !== undefined ? undefined
      : target === 'cloudflare' ? await this.cloudflare.setting(accountId, 'core', 'LICENSE_TENANT_ID') : this.onpremise.setting('LICENSE_TENANT_ID')
    return write('text.keptOwner', strings({ noted, running, license: license?.tenant_id }))
  }

  /** Sets up every app from a release. An update passes `steps` to prepare a backup and to check each app before the next one. */
  async apply(choice, release, steps, plan) {
    const { target, database } = choice
    plan ??= await this.check(choice)
    const email = this.owner
    // Noted before anything changes, because a new Core only has what it gets now.
    const tenant = await this.tenant(target, choice.accountId)
    this.store.update({ tenant })
    const owner = { email, password: this.store.secret('password', readablePassword) }
    // Recorded with the first thing that is created, so a stopped attempt can still be changed.
    const begin = () => this.store.update({ install: choice, email, domain: plan.domain, hosts: plan.hosts ?? null })
    const apps = ssoApps(target, plan.urls)

    if (target === 'cloudflare') await this.installCloudflare({ ...choice, ...plan, release, tenant, owner, begin, apps, steps })
    else {
      this.store.update({ cloudflareCore: { status: 'skipped', scopes: [] } })
      await this.installOnPremise({ ...choice, ...plan, release, tenant, owner, begin, apps, steps })
    }
    await this.step('verify', async () => {
      // On-premise the vibe-heartbeat container sends the first ones when it starts.
      if (target === 'cloudflare') await this.owners.heartbeat(plan.urls.vibe)
      await this.owners.verify(target, plan.urls, owner, apps, { setup: !steps })
    })
    // Reusing Hyperdrive can skip begin() on upgrades.
    this.store.update({ install: choice,
      result: { target, database, storage: choice.storage, email, version: release.version, urls: plan.urls,
        cloudflareCore: this.store.state.cloudflareCore ?? { status: 'skipped', scopes: [] } } })
    return this.result
  }

  /** Creates the owner in Core and registers the apps there. The other apps have no accounts of their own. */
  async prepareCore({ urls, tenant, owner, apps }) {
    await this.owners.claim(urls.core, owner)
    await this.owners.completeOwner(urls, owner.email, tenant)
    await this.owners.register(urls, apps)
  }

  async installCloudflare({ accountId, database, zoneId, hosts, urls, release, tenant, owner, begin, apps, storage, storageDir, fileServers, connectCore,
    steps }) {
    const { cloudflare } = this
    const binding = database === 'd1' ? 'd1' : 'hyperdrive'
    const packs = await this.step('download', async () => {
      const list = {}
      for (const id of workers) {
        const pack = await unpackPackage(this.shared, id, release.packages[id])
        if (!pack.manifest.variants?.[binding]) throw new Stop('packageMissing', { app: id })
        list[id] = pack
      }
      return list
    })
    await steps?.prepare({ packs })
    // An update keeps its databases, so it does not show this step.
    const step = steps ? (id, work) => work() : (id, work) => this.step(id, work)
    const databaseId = await step('database', async () => {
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
      return id => created[id]
    })
    const files = { storage, storageDir, fileServers, env: this.env }
    const needsR2 = storage === 'r2' || storage === 'node'
    const bucket = needsR2 ? await cloudflare.createR2(accountId, r2Bucket) : undefined
    if (storage === 'node') {
      const nodes = fileServerIds(fileServers)
      for (const id of nodes)
        await cloudflare.deployCompanion({ id, accountId, module: 'file-server', r2: bucket,
          settings: { vars: { OBJECT_STORAGE_BACKEND: 'node' }, secrets: { FILE_SERVER_TOKEN: this.store.secret('fileServerToken') } } })
      await cloudflare.deployCompanion({ id: 'file-server', accountId, module: 'file-server', nodes,
        settings: { vars: { OBJECT_STORAGE_BACKEND: 'node' }, secrets: { FILE_SERVER_TOKEN: this.store.secret('fileServerToken') } } })
    }
    const keySource = prepareConnectorKey(this.store, await cloudflare.secretNames(accountId, 'core'))
    const secret = name => name === 'connectorKey' && keySource === 'worker' ? '' : this.store.secret(name)
    const settings = workerSettings({ tenant, database: binding, urls, secret, storage: files,
      email: this.email.current, target: 'cloudflare', accountId, aiKeys: this.aiKeys })
    writePrivate(this.store.path('deploy', 'email.env.example'), template(this.email.current ?? { provider: 'later' }))
    for (const id of ids) await this.step(id, async () => {
      await cloudflare.deploy({ id, accountId, pack: packs[id], database: binding, databaseId: databaseId(id), settings: settings[id],
        r2: storage === 'r2' ? bucket : undefined, fileServers: storage === 'node' })
      if (id === 'core') {
        await cloudflare.attach(accountId, id, hosts.core, zoneId, from => steps?.moving({ from, to: id, hostname: hosts.core, zoneId }))
        await this.prepareCore({ urls, tenant, owner, apps })
        // An update keeps the connection as it is, and never creates a token or asks for a sign-in.
        if (!steps) try {
          await connectCloudflareToCore({ owners: this.owners, cloudflare, store: this.store, urls, accountId,
            wanted: connectCore === true, sleep: this.sleep, signal: this.abort.signal, ui: this.ui })
        } catch (error) {
          if (error instanceof Stop && error.code === 'cancelled') throw error
          this.store.update({ cloudflareCore: { status: 'failed', scopes: [] } })
          this.log('Cloudflare could not be saved in Blasto Core.')
        }
      } else {
        // An earlier version put its own sign-in in front of Command Center.
        if (id === 'command-center') await cloudflare.retire(accountId, retired, zoneId)
        await cloudflare.attach(accountId, id, hosts[id], zoneId)
        await this.owners.open(id, urls, owner)
      }
      if (id === 'pulse') await this.owners.link(urls, owner)
      if (id === 'vibe')
        await cloudflare.deployCompanion({ id: 'vibe-heartbeat', accountId, settings: settings['vibe-heartbeat'] })
      await steps?.passed(id)
      if (database === 'd1') await cloudflare.verifyD1(accountId, id, databaseId(id))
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
    return id
  }

  async installOnPremise({ database, hosts, urls, release, tenant, owner, begin, apps, storage, storageDir, fileServers, steps }) {
    const chooseAccount = accounts => accounts.length === 1 ? accounts[0].id
      : this.ui.choose('account', accounts.map(({ id, name }) => ({ value: id, label: name })))
    const step = steps ? (id, work) => work() : (id, work) => this.step(id, work)
    const d1 = await step('database', async () => {
      if (database === 'mysql') return
      if (database === 'own-mysql') {
        begin()
        return this.ownMysql.save()
      }
      return this.onpremise.createD1(this.ui, chooseAccount)
    })
    let accountId = d1?.accountId ?? this.store.state.emailAccountId
    if (this.email.current.provider === 'cloudflare' && !accountId) {
      const { accounts } = await this.connectCloudflare()
      accountId = await chooseAccount(accounts)
      this.store.update({ emailAccountId: accountId })
    }
    begin()
    // An update can start from anywhere, so it takes over the keys that the apps already have.
    const files = steps ? this.onpremise.installedKeys(cloudNames[storage] ?? []) : {}
    const keys = steps ? this.onpremise.installedKeys(aiKeyNames) : {}
    const downloaded = steps && (() => this.ui.step('download', 'done'))
    if (steps) this.ui.step('download', 'active')
    await step('start', () => this.onpremise.start({ images: release.images, tenant, hosts, urls, d1, ...owner,
      mysql: database === 'own-mysql' ? this.ownMysql.current : undefined,
      storage: { storage, storageDir, fileServers, env: Object.keys(files).length ? files : this.env }, delivery: this.email.current,
      accountId, aiKeys: { ...keys, ...this.aiKeys }, before: steps && (() => {
        downloaded()
        return steps.prepare({})
      }) }))
    for (const id of ids) await this.step(id, async () => {
      if (id === 'core') {
        await this.prepareCore({ urls, tenant, owner, apps })
        return steps?.passed(id)
      }
      // Here the gateway asks for the password of Vibe. See ssoApps for the apps without shared sign-in.
      if (!apps.includes(id)) {
        await this.owners.waitFor(urls[id], id, id === 'vibe' ? { authorization: basicAuth(owner) } : {})
        return steps?.passed(id)
      }
      await this.owners.open(id, urls, owner)
      if (id === 'pulse') await this.owners.link(urls, owner)
      await steps?.passed(id)
    })
  }
}

module.exports = { Installer, Stop, normalizeDomain, targets, databases, storages, emailProviders, services, installDefaults }
