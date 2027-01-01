const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ask, write, strings } = require('../blasto-runtime')
const { Stop } = require('./stop')
const { retired, services, ssoApps, workerName } = require('./services')
const { dumpMysql, restoreMysql } = require('./mysql-backup')

const cloudTarget = target => target === 'cloudflare'
const lastStep = (pack, database) => String((pack.manifest.variants[database === 'd1' ? 'd1' : 'hyperdrive'].config.migrations ?? []).at(-1)?.tag ?? '')
/** Blasto chooses what a person is told. */
function problem(event, vars = {}) {
  try { ask('text.updateProblem', event) } catch (error) { return Object.assign(error, { vars }) }
}
/** What a lock says, or nothing when there is none. Another program can remove it at any moment. */
function lockIn(file) {
  try { return { mtimeMs: fs.statSync(file).mtimeMs, text: fs.readFileSync(file, 'utf8') } } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
/** The names of what a backup may hold. Blasto leaves out the parts that only earlier versions installed. */
const managed = named => ask('judge.managed', { items: Object.keys(named) })
const cancelled = error => error instanceof Stop && error.code === 'cancelled'

/**
 * Moves an installed stack to the next release and back. Nothing changes before every part is downloaded and checked and a
 * backup exists. When an app fails, the previous release comes back by itself. state.json records each phase, so a computer
 * that turns off in the middle can still go back.
 */
class Updates {
  constructor(installer, { releaseKey, now = () => new Date() }) {
    Object.assign(this, { installer, releaseKey, now, store: installer.store, cloudflare: installer.cloudflare,
      onpremise: installer.onpremise, owners: installer.owners })
  }

  /** What is installed and what can be undone. Reads only this computer. */
  get status() {
    const { result, update } = this.store.state
    if (!result) return null
    const undo = update && update.phase !== 'undone' && !(update.final && update.phase === 'done') && fs.existsSync(update.backup.dir)
    return { installed: result.version, target: result.target, interrupted: ['preparing', 'running'].includes(update?.phase),
      undo: undo ? { version: update.from, at: update.at } : null }
  }

  /** The current release, with only what Blasto signed. */
  async release() {
    const { result } = this.store.state
    ask('judge.mayUpdate', strings({ interrupted: false, version: result?.version ?? '', offered: '' }))
    return this.installer.release(result.target, { update: true })
  }

  /** Whether a newer release exists. */
  async check() {
    const release = await this.release()
    const { version: installed } = this.store.state.result
    return { installed, offered: release.version, newer: this.order(installed, release.version) === 'newer' }
  }

  order(installed, offered) { return write('ask.versions', { installed, offered }) }

  /** Only one program may change the stack at a time. A lock whose program has ended does not count. */
  async locked(work) {
    if (this.busy) throw problem('running')
    this.busy = true
    try {
      const file = this.store.path('update.lock')
      await this.lock(file)
      try {
        // Another program may have changed the stack since this one started.
        this.store.reload()
        return await work()
      } finally { fs.rmSync(file, { force: true }) }
    } finally { this.busy = false }
  }

  async lock(file) {
    fs.mkdirSync(this.store.dir, { recursive: true, mode: 0o700 })
    const own = String(process.pid)
    const take = () => {
      try { fs.writeFileSync(file, own, { flag: 'wx', mode: 0o600 }) } catch (error) {
        if (error.code === 'EEXIST') return false
        throw error
      }
      return true
    }
    if (take()) return
    if (this.running(file)) throw problem('running')
    fs.rmSync(file, { force: true })
    if (!take()) throw problem('running')
    // Two programs can find the same old lock. The second one then removes the new lock of the first.
    await new Promise(resolve => setTimeout(resolve, 200))
    if (lockIn(file)?.text !== own) throw problem('running')
  }

  /** Whether the program that wrote a lock still runs. After a restart of the computer the same number means another program. */
  running(file) {
    const lock = lockIn(file)
    if (!lock) return false
    const { text, mtimeMs } = lock, pid = Number(text)
    // A new lock is empty for a moment.
    if (!text) return mtimeMs > Date.now() - 10000
    if (!pid || pid === process.pid || mtimeMs < Date.now() - os.uptime() * 1000) return false
    try { return process.kill(pid, 0) } catch (error) { return error.code === 'EPERM' }
  }

  /** Whether another program, such as the open installer or the one in the background, changes the stack right now. */
  get elsewhere() {
    const file = this.store.path('update.lock')
    try { return !this.busy && this.running(file) } catch { return false }
  }

  /** An install or a repair of the same stack. It never runs next to an update, or on top of one that stopped in the middle. */
  install(work) {
    return this.locked(async () => {
      const { result } = this.store.state
      ask('judge.mayUpdate', strings({ interrupted: this.status?.interrupted === true, version: result?.version ?? 'new', offered: '' }))
      const next = await work()
      // The backup belongs to another version now, so nothing leads back to it any more.
      if (result && result.version !== next.version) this.store.update({ update: undefined })
      return next
    })
  }

  /** `confirm` is asked before an update that Cloudflare could not take back. `accept` can still refuse the release that is offered now. */
  update({ confirm = kind => this.installer.ui.confirm(kind, {}), accept } = {}) {
    return this.locked(async () => {
      const { state } = this.store
      const may = offered => ask('judge.mayUpdate', strings({ interrupted: this.status?.interrupted === true, version: state.result?.version ?? '', offered }))
      may('')
      const { target, database } = state.install
      const release = await this.release()
      may(release.version)
      accept?.(release.version)
      this.from = state.result.version
      this.to = release.version
      this.final = false
      if (cloudTarget(target)) await this.installer.connectCloudflare()
      if (database === 'own-mysql') await this.installer.connectMysql({ target })
      // A new version that does not start within three minutes counts as broken.
      this.owners.attempts = 36
      await this.greet()
      const steps = { prepare: work => this.prepare(work, confirm), passed: id => this.passed(id),
        // Written down before the address moves, so that the way back knows where it was.
        moving: moved => this.record({ moved }) }
      this.changing = true
      try {
        const result = await this.installer.apply(this.installer.completed(state.install), release, steps)
        this.record({ phase: 'done' })
        this.clean()
        return result
      } catch (error) {
        // Before the backup is complete nothing has changed.
        if (state.update?.phase !== 'running') throw error
        this.installer.log(error.stack)
        await this.restore()
        throw cancelled(error) ? error : problem('undone', { version: this.from, app: error.vars?.app ?? '' })
      } finally { this.changing = false }
    })
  }

  /** Goes back to the release before the last update, or finishes an interrupted one that way. */
  undo() {
    return this.locked(async () => {
      ask('judge.mayUndo', strings({ version: this.status?.undo?.version ?? '' }))
      this.changing = true
      try { await (this.store.state.update.phase === 'preparing' ? this.abandon() : this.restore()) } finally { this.changing = false }
      return this.installer.result
    })
  }

  record(values) { this.store.update({ update: { ...this.store.state.update, ...values } }) }

  /** The last moment before something changes. `work` holds the unpacked packages on Cloudflare. */
  async prepare({ packs }, confirm) {
    if (packs) {
      const { install, deployed } = this.store.state
      this.final = deployed[workerName(retired)] === true && !ask('judge.goBack', strings({ app: retired }))
      for (const [id, pack] of Object.entries(packs)) if (deployed[workerName(id)]) {
        const installed = await this.cloudflare.storageTag(install.accountId, workerName(id))
        if (!ask('judge.goBack', strings({ app: id, installed, offered: lastStep(pack, install.database) }))) this.final = true
      }
      if (this.final && !await confirm('noUndo')) throw problem('declined')
    }
    await this.installer.step('backup', async () => {
      const dir = this.store.path('backups', this.now().toISOString().replace(/\W/g, '') + '-' + crypto.randomBytes(3).toString('hex'))
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const { update: last } = this.store.state
      const update = { from: this.from, to: this.to, at: this.now().toISOString(), ...(this.final && { final: true }) }
      // The apps of a server stop for their backup. A computer that turns off now must know to start them again.
      if (!packs) this.store.update({ update: { ...update, phase: 'preparing', last, backup: { dir } } })
      try {
        const backup = await this.backup(dir)
        this.store.update({ update: { ...update, phase: 'running', backup: { dir, ...backup } } })
      } catch (error) {
        // Whoever stopped the update still wants the apps to start again. Until they do, the note about it stays.
        this.installer.resume()
        if (!packs) await this.onpremise.up()
        this.store.update({ update: last })
        fs.rmSync(dir, { recursive: true, force: true })
        if (error instanceof Stop) throw error
        this.installer.log(error.stack)
        throw problem('backup')
      }
    })
  }

  /** Copies the data and notes which programs run now. */
  async backup(dir) {
    const { store, cloudflare } = this
    const { state } = store
    const { target, database, accountId } = state.install
    const snapshots = {}
    for (const { id } of services) {
      const snapshot = await this.owners.recovery(id, this.context.urls, this.context.owner)
      if (snapshot) snapshots[id] = snapshot
    }
    const backup = { snapshots, d1: {} }
    if (cloudTarget(target)) {
      backup.workers = {}
      for (const name of managed(state.deployed)) if (name !== workerName(retired)) {
        const version = await cloudflare.liveVersion(accountId, name)
        if (!version) throw problem('backup')
        backup.workers[name] = version
      }
      for (const name of managed(database === 'd1' ? state.d1 : {})) backup.d1[state.d1[name]] = await cloudflare.bookmarkD1(accountId, state.d1[name])
    } else {
      const { coreD1 } = state
      if (database === 'd1') backup.d1[coreD1.id] = await cloudflare.bookmarkD1(coreD1.accountId, coreD1.id, { token: store.secrets.d1Token })
      backup.volumes = await this.onpremise.saveVolumes(dir)
      if (!this.separateMysql) {
        backup.databases = 'mysql.sql'
        await this.onpremise.saveDatabases(dir, backup.databases)
      }
    }
    if (this.separateMysql) {
      backup.mysql = 'mysql.jsonl.gz'
      await this.withMysql(connection => dumpMysql(connection, path.join(dir, backup.mysql)))
    }
    return backup
  }

  /** The MySQL database that is not in a container of this stack, if there is one. */
  get separateMysql() {
    const { target, database } = this.store.state.install
    return database === 'own-mysql' || database === 'mysql' && cloudTarget(target)
  }

  async withMysql(work) {
    const { ownMysql, planetscale, ui } = this.installer
    const { target, database } = this.store.state.install
    if (database === 'own-mysql' && !ownMysql.current) await this.installer.connectMysql({ target })
    const connection = database === 'own-mysql' ? await ownMysql.open(ownMysql.current, ownMysql.current.options) : await planetscale.open(ui)
    try { return await work(connection) } finally { await connection.end().catch(() => {}) }
  }

  /** Addresses and sign-in, as the checks of the apps need them. */
  get context() {
    const { result } = this.store.state
    return { target: result.target, urls: result.urls, owner: { email: result.email, password: this.store.secrets.password },
      apps: ssoApps(result.target, result.urls) }
  }

  /**
   * Signs in once with the password from the install. Most owners change it, and then the apps are checked without a sign-in.
   */
  greet() { return this.owners.greet(this.context.urls, this.context.owner) }

  /** Called after each app of a new release. The next one only starts when this one works. */
  passed(id) {
    const { target, urls, owner, apps } = this.context
    return this.owners.checkApp(target, id, urls, owner, apps, { setup: false, attempts: this.owners.attempts })
  }

  /** The apps that do not run or cannot use their data. Nothing else, such as a sign-in, may bring back a backup of the data. */
  async unhealthy(attempts) {
    const { target, urls, owner, apps } = this.context
    const failed = []
    await this.greet()
    for (const { id } of services) {
      try { await this.owners.checkHealth(target, id, urls, owner, apps, { attempts }) } catch (error) {
        if (cancelled(error)) throw error
        this.installer.log(`${id}: ${error.message}`)
        failed.push(id)
      }
    }
    return failed
  }

  /** Ends an update that stopped before its backup was complete. Only the apps need to start again. */
  async abandon() {
    this.installer.resume()
    const { backup, last } = this.store.state.update
    await this.installer.step('restore', () => this.onpremise.up())
    this.store.update({ update: last })
    fs.rmSync(backup.dir, { recursive: true, force: true })
  }

  /**
   * Brings the previous release back. The programs go back first. When they work with what is saved now, everything that was
   * saved since the update stays. Otherwise the apps go back to their own note, and only then the backup of the data returns.
   */
  async restore() {
    const { installer, store } = this
    // A person who stops an update wants the old release back, so the way back does not stop halfway.
    installer.resume()
    const { update } = store.state
    this.record({ phase: 'running' })
    try {
      await installer.step('restore', async () => {
        await this.programsBack(update.backup)
        let failed = []
        // Once some of the data has returned, all of it has to, also when the last try stopped halfway.
        if (!update.data) {
          failed = await this.unhealthy(24)
          for (const id of failed) if (update.backup.snapshots[id])
            await this.owners.recovery(id, this.context.urls, this.context.owner, update.backup.snapshots[id])
          if (failed.length) failed = await this.unhealthy(3)
        }
        if (update.data || failed.length) {
          await this.dataBack(update.backup)
          failed = await this.unhealthy(24)
        }
        if (failed.length) throw new Stop('verifyFailed', { app: failed[0] })
      })
    } catch (error) {
      // The backup stays, and the next try starts from the beginning.
      installer.log(error.stack)
      throw problem('undo', { folder: update.backup.dir })
    }
    store.update({ result: { ...store.state.result, version: update.from }, update: { ...store.state.update, phase: 'undone' } })
  }

  /** What a backup of Cloudflare may bring back. An earlier installer also saved Admin and the database of the website. */
  returning({ d1, workers = {} }) {
    const names = this.store.state.d1 ?? {}
    // Only the state knows which database an ID belongs to.
    const kept = managed(names), left = Object.keys(names).filter(name => !kept.includes(name)).map(name => names[name])
    return { d1: Object.entries(d1).filter(([id]) => !left.includes(id)), workers: managed(workers).map(name => [name, workers[name]]) }
  }

  async programsBack({ dir, ...backup }) {
    const { install } = this.store.state
    if (!cloudTarget(install.target)) return this.onpremise.startSaved(dir)
    // The address goes back first. The Worker that had it before still runs.
    const { moved } = this.store.state.update
    if (moved) await this.cloudflare.attach(install.accountId, moved.from, moved.hostname, moved.zoneId)
    // Newest first, because the other apps rely on Core.
    for (const [name, version] of this.returning(backup).workers.reverse())
      if (await this.cloudflare.liveVersion(install.accountId, name) !== version) await this.cloudflare.rollBack(install.accountId, name, version)
  }

  async dataBack({ dir, volumes: saved, databases, mysql, ...backup }) {
    const { store, cloudflare } = this
    const { d1, workers } = this.returning(backup)
    const { target, accountId } = store.state.install
    const cloud = cloudTarget(target)
    // An earlier installer also copied the volume of Admin.
    const listed = { items: cloud ? [] : saved, databases: Boolean(databases) }
    if (!ask('judge.dataReturns', listed)) throw problem('backup')
    const volumes = ask('judge.volumes', listed)
    if (!this.onpremise.hasVolumes(dir, volumes) || [databases, mysql].some(file => file && !fs.existsSync(path.join(dir, file)))) throw problem('backup')
    this.record({ data: true })
    if (!cloud) await this.onpremise.stop()
    if (mysql) await this.withMysql(connection => restoreMysql(connection, path.join(dir, mysql)))
    for (const [id, bookmark] of d1)
      await cloudflare.restoreD1(cloud ? accountId : store.state.coreD1.accountId, id, bookmark, cloud ? {} : { token: store.secrets.d1Token })
    if (!cloud) {
      await this.onpremise.loadVolumes(dir, volumes)
      if (databases) await this.onpremise.loadDatabases(dir, databases)
      return this.onpremise.startSaved(dir)
    }
    // A new deployment restarts the apps, so none of them keeps what it had read before.
    for (const [name, version] of workers) await cloudflare.rollBack(accountId, name, version)
  }

  /** Only the last backup stays. */
  clean() {
    const { dir } = this.store.state.update.backup
    const folder = path.dirname(dir)
    for (const name of fs.readdirSync(folder)) if (name !== path.basename(dir))
      try { fs.rmSync(path.join(folder, name), { recursive: true, force: true }) } catch (error) { this.installer.log(error.message) }
  }
}

module.exports = { Updates }
