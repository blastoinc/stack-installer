const { Stop } = require('./stop')
const { ask, strings, constants } = require('../blasto-runtime')
const { services, heartbeatTokens, ssoPath } = require('./services')

const clientsPath = '/api/admin/sso/clients'
const ownerPath = '/api/users/owner'
// blasto/owners.blasto decides what Core and the apps are told and when they are ready. This file asks them.
const { signInPaths, checks, heartbeats, recoverable } = constants()

const basicAuth = ({ email, password }) => 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64')

/** Whether the page of an app reports a finished setup. */
const finished = (app, data) => ask('judge.setup', {
  app, answered: Boolean(data), authenticated: data?.authenticated === true,
  steps: (Array.isArray(data?.steps) ? data.steps : []).filter(step => step?.status === 'complete').map(({ id }) => String(id)),
  checklist: Object.entries(data?.checklist ?? {}).filter(([, value]) => value === true).map(([name]) => name),
})
const texts = list => (Array.isArray(list) ? list : []).filter(value => typeof value === 'string')

// Creates the owner in Core right after it starts, before anyone else can, and signs that owner in to the other apps.
class Owners {
  constructor({ fetch = globalThis.fetch, store, sleep, signal, attempts = 120 }) {
    Object.assign(this, { fetch, store, sleep, signal, attempts })
  }

  async request(url, path, { body, method = body ? 'POST' : 'GET', cookie, authorization } = {}) {
    const response = await this.fetch(url + path, {
      method, redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/json', Origin: url, ...(body && { 'Content-Type': 'application/json' }),
        ...(cookie && { Cookie: cookie }),
        ...(authorization && { Authorization: authorization }) },
      body: body && JSON.stringify(body),
    })
    const cookies = (response.headers.getSetCookie?.() ?? []).map(line => line.split(';')[0]).join('; ')
    const data = await response.json().catch(() => null)
    if (response.status >= 400) ask('text.serviceStatus', String(response.status))
    return { status: response.status, data, cookies, location: response.headers.get('location') }
  }

  /** Repeats a request until `ready` accepts its status and data. Ends with `problem` after the given attempts. */
  async until(problem, url, path, { ready = status => status < 300, attempts = 12, ...options } = {}) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await this.sleep(5000)
      if (this.signal?.aborted) throw new Stop('cancelled')
      try {
        const response = await this.request(url, path, options)
        if (ready(response.status, response.data)) return response
      } catch (error) {
        if (error instanceof Stop && (error.code !== 'serviceUnavailable' || attempt + 1 === attempts)) throw error
      }
    }
    throw problem
  }

  waitFor(url, app, options) {
    return this.until(new Stop('appNotReady', { app }), url, '/', { ready: status => status < 500, attempts: this.attempts, ...options })
  }

  signIn(id, urls, { email, password }) {
    return this.request(urls[id], signInPaths[id], { body: { username: email, email, password } })
  }

  /** Signs in to Core and returns its session. A refused password is not repeated, because that would lock the account. */
  async signInCore(urls, owner, problem) {
    const { status, cookies } = await this.until(problem, urls.core, signInPaths.core,
      { body: { username: owner.email, ...owner }, ready: status => status < 500 })
    if (status >= 300 || !cookies) throw problem
    return cookies
  }

  /** Starts a new session for updates. An owner who changed the password or uses a second step has none, which is fine. */
  async greet(urls, owner) {
    this.guest = false
    this.coreCookie = undefined
    const { status, cookies } = await this.until(new Stop('verifyFailed', { app: 'core' }), urls.core, signInPaths.core,
      { body: { username: owner.email, ...owner }, ready: status => status < 500 }).catch(error => {
      if (error.code === 'cancelled') throw error
      return {}
    })
    // No answer means that Core does not run. Its own check finds that.
    if (status < 300 && cookies) this.coreCookie = cookies
    else this.guest = true
  }

  /** Creates the owner in Core. Admin cannot issue an invite yet, so Core accepts a generated code together with its token. */
  async claim(url, { email, password }) {
    const { store } = this, { claimed } = store.state
    await this.waitFor(url, 'core')
    if (claimed?.core) return
    const { status } = await this.request(url, '/auth/setup', { body: { username: email, email, password,
      invite_code: store.secret('coreInvite'), setup_token: store.secret('coreToken') } })
    // An earlier run may have stopped between the setup and saving it. The password then still works.
    if (status >= 300) await this.signInCore({ core: url }, { email, password }, new Stop('ownerFailed', { app: 'core' }))
    store.update({ claimed: { ...claimed, core: true } })
  }

  /** Calls Core with its service token and returns the data. `accepts` may ask for more than a successful answer. */
  async askCore(urls, path, { accepts = Boolean, problem = new Stop('ssoFailed', { app: 'core' }), ...options } = {}) {
    const { data } = await this.until(problem, urls.core, path, { ...options,
      authorization: 'Bearer ' + this.store.secret('coreToken'), ready: (status, data) => status < 300 && Boolean(accepts(data)) })
    return data
  }

  /** Setup saves the login separately. Fill gaps in the Core user without resetting an existing role or profile. */
  async completeOwner(urls, email, account, tenant) {
    const problem = new Stop('ownerFailed', { app: 'core' })
    const user = await this.askCore(urls, ownerPath, { problem, accepts: data => data?.id === 'owner' &&
      (data.email == null || typeof data.email === 'string') && (data.display_name == null || typeof data.display_name === 'string') &&
      (data.apps == null || typeof data.apps === 'object' && !Array.isArray(data.apps)) })
    const saved = user.apps ?? {}
    const { email: login, display_name, roles, tenant: assigned } = ask('make.owner', {
      email: user.email?.trim() ?? '', displayName: user.display_name?.trim() ?? '', login: email,
      names: texts([account.display_name, account.name]), tenant: tenant ?? '', savedTenant: String(saved.command_center?.scopes?.tenant_id ?? ''),
      roles: Object.fromEntries(Object.entries(saved).map(([app, value]) => [app, String(value?.role || '')])),
    })
    const body = { ...(login && { email: login }), ...(display_name && { display_name }) }
    // Core replaces the whole apps map on PATCH. Keep custom apps, permissions and scopes.
    const apps = { ...saved }
    for (const [app, role] of Object.entries(roles)) apps[app] = { ...apps[app], role }
    if (assigned) apps.command_center = { ...apps.command_center, scopes: { ...apps.command_center?.scopes, tenant_id: assigned } }
    if (assigned || Object.keys(roles).length) body.apps = apps
    if (Object.keys(body).length) await this.askCore(urls, ownerPath, { problem, method: 'PATCH', body })
  }

  /**
   * Registers the apps in Core, and their desktop and mobile apps as public clients without a secret. Newer versions of
   * Core list those already. Every run sends the same clients and secrets and keeps names and addresses of the customer.
   */
  async register(urls, apps) {
    const call = (path, options) => this.askCore(urls, path, options)
    const { clients: saved = [] } = await call(clientsPath)
    const clients = ask('make.registrations', { apps, urls: strings(urls), saved: saved.map(client => ({
      client_id: String(client.client_id), app: '', name: client.name ?? '', public: client.public === true,
      redirect_uris: texts(client.redirect_uris), post_logout_redirect_uris: texts(client.post_logout_redirect_uris),
      backchannel_logout_uri: client.backchannel_logout_uri ?? '',
    })) })
    for (const { client, secret } of clients)
      await call(clientsPath, { body: { ...client, ...(secret && { client_secret: this.store.secret(secret) }) } })
  }

  /** Opens an app like a browser that is signed in to Core only. Returns the session of the app. */
  async enter(id, urls, coreCookie) {
    const url = urls[id], problem = new Stop('ssoFailed', { app: id })
    const answered = { ready: status => status < 500 }
    await this.until(problem, url, '/api/auth/session', { ready: (status, data) =>
      status < 300 && data?.sso_enabled === true && data.sso_login_url === ssoPath + 'login' })
    const login = await this.until(problem, url, ssoPath + 'login', answered)
    const target = URL.parse(login.location ?? '')
    if (!target || !ask('judge.ssoLogin', { id, urls: strings(urls), login: strings({ status: login.status,
      address: target.origin + target.pathname, client_id: target.searchParams.get('client_id'),
      redirect_uri: target.searchParams.get('redirect_uri') }) })) throw problem
    const { location } = await this.until(problem, urls.core, target.pathname + target.search, { ...answered, cookie: coreCookie })
    if (!ask('judge.ssoReturn', { id, urls: strings(urls),
      login: strings({ address: location, code: URL.parse(location ?? '')?.searchParams.get('code') }) })) throw problem
    // The code works once, so this request is not repeated.
    const { cookies } = await this.until(problem, url, location.slice(url.length),
      { cookie: login.cookies, attempts: 1, ready: status => status === 302 })
    if (!cookies) throw problem
    return cookies
  }

  /** Opens a new app as the owner once. This proves the shared sign-in and makes the app create its tables. */
  async open(id, urls, owner) {
    await this.waitFor(urls[id], id)
    const { opened } = this.store.state
    if (opened?.[id]) return
    this.coreCookie ??= await this.signInCore(urls, owner, new Stop('verifyFailed', { app: 'core' }))
    const cookie = await this.enter(id, urls, this.coreCookie)
    await this.until(new Stop('appNotReady', { app: id }), urls[id], checks[id].page, { cookie })
    this.store.update({ opened: { ...opened, [id]: true } })
  }

  /** Saves the addresses of Core and Vibe and a Core token in the settings of Bots and Pulse. Done once, so later changes stay. */
  async link(urls, owner) {
    const { state, secrets } = this.store
    // With the password, so this also covers the sign-in of older apps.
    const session = async app => {
      const { status, cookies } = await this.signIn(app, urls, owner)
      if (status >= 300 || !cookies) throw new Stop('linkFailed', { app })
      return cookies
    }
    for (const [app, method] of [['bots', 'PUT'], ['pulse', 'PATCH']]) {
      if (state.linked?.[app]) continue
      // Core keeps one token. A new one would replace the one that the other app already uses.
      if (!secrets.coreUserToken) {
        const { data } = await this.request(urls.core, '/api/auth/token', { body: {}, cookie: await session('core') })
        if (!data?.token) throw new Stop('linkFailed', { app: 'core' })
        this.store.keep('coreUserToken', data.token)
      }
      await this.until(new Stop('linkFailed', { app }), urls[app], '/api/settings', { method, cookie: await session(app),
        body: { core_url: urls.core, core_token: secrets.coreUserToken, vibe_url: urls.vibe } })
      this.store.update({ linked: { ...state.linked, [app]: true } })
    }
  }

  /** Sends the first heartbeats, because a new schedule can take several minutes to start. */
  async heartbeat(url) {
    const tokens = heartbeatTokens(name => this.store.secret(name))
    for (const service of heartbeats)
      await this.until(new Stop('heartbeatFailed'), url, '/api/setup/heartbeat',
        { body: { service }, authorization: 'Bearer ' + tokens[`VIBE_${service.toUpperCase()}_TOKEN`] })
  }

  /** Whether an app runs and can use its data. Works without a sign-in, but some apps then only show that they run. */
  async checkHealth(target, app, urls, owner, apps, { attempts } = {}) {
    const answers = options => this.until(new Stop('verifyFailed', { app }), urls[app], checks[app].health, { ...(attempts && { attempts }), ...options,
      ready: (status, data) => ask('judge.health', strings({ status, safe: data?.safe_mode === true, open: !options.cookie && !options.authorization })) })
      // An app that asks for a license runs. Neither another version nor older data would change that.
      .catch(error => { if (error.code !== 'licenseRefused') throw error })
    if (target === 'on-premise' && app === 'vibe') return void await answers({ authorization: basicAuth(owner) })
    if (app === 'core') return void await answers({ authorization: 'Bearer ' + this.store.secret('coreToken') })
    // The app has to run before it can take part in the shared sign-in.
    await answers({})
    if (this.guest || !this.coreCookie || !apps.includes(app)) return
    const cookie = await this.enter(app, urls, this.coreCookie).catch(error => { if (error.code === 'cancelled') throw error })
    if (cookie) await answers({ cookie })
  }

  /**
   * Whether one app answers, reports itself healthy and has finished its setup. `attempts` limits the waiting. Without
   * `setup`, as in an update, the checklist of the owner does not count.
   */
  async checkApp(target, app, urls, owner, apps, { coreCookie, attempts, setup = true } = {}) {
    if (this.guest) return this.checkHealth(target, app, urls, owner, apps, { attempts })
    const { health, page } = checks[app]
    const problem = new Stop('verifyFailed', { app })
    const wait = { ...(attempts && { attempts }) }
    const healthy = options => this.until(problem, urls[app], health,
      { ...wait, ...options, ready: (status, data) => status < 300 && data?.safe_mode !== true })
    if (target === 'on-premise' && app === 'vibe') {
      // Its container has no accounts and no checklist. The gateway must ask for the password and accept it.
      await healthy({ authorization: basicAuth(owner) })
      await this.until(problem, urls[app], health, { ...wait, ready: status => status === 401 })
      return
    }
    if (app !== 'core' && !apps.includes(app)) return void await healthy()
    coreCookie ??= this.coreCookie ??= await this.signInCore(urls, owner, new Stop('verifyFailed', { app: 'core' }))
    const cookie = app === 'core' ? coreCookie : await this.enter(app, urls, coreCookie)
    await healthy({ cookie })
    if (setup) await this.until(problem, urls[app], page, { ...wait, cookie, ready: (status, data) => status < 300 && finished(app, data) })
  }

  /**
   * Asks an app to note its own state before an update, or to go back to such a note. Only apps with a history of database
   * versions can. Going back keeps what was saved since. Returns nothing when the app cannot do it.
   */
  async recovery(app, urls, owner, snapshot) {
    if (!recoverable.includes(app) || this.guest) return
    try {
      this.coreCookie ??= await this.signInCore(urls, owner, new Stop('verifyFailed', { app: 'core' }))
      const cookie = await this.enter(app, urls, this.coreCookie)
      const { status, data } = await this.request(urls[app], '/api/recovery/' + (snapshot ? 'rollback' : 'snapshots'),
        { cookie, body: snapshot ? { snapshot_id: snapshot } : { label: 'Before an update' } })
      const answer = data?.data ?? data
      const id = answer?.snapshot_id ?? answer?.snapshot?.id ?? answer?.snapshot
      return status < 300 && typeof id === 'string' ? id : undefined
    } catch (error) { if (error.code === 'cancelled') throw error }
  }

  /**
   * The last step. Checks that Core knows the desktop and mobile apps as public clients. Signs in to Core once and opens
   * every app with that session. Then asks each app whether it is healthy and has finished its setup. `apps` are the ones
   * that sign in through Core.
   */
  async verify(target, urls, owner, apps, { setup = true } = {}) {
    await this.until(new Stop('ssoFailed', { app: 'core' }), urls.core, '/.well-known/openid-configuration', { ready: (status, data) =>
      status < 300 && data?.issuer === urls.core && data.authorization_endpoint === urls.core + '/authorize' })
    await this.askCore(urls, clientsPath, { accepts: data => ask('judge.clients',
      { items: (data?.clients ?? []).filter(client => client.public === true).map(client => String(client.client_id)) }) })
    await this.askCore(urls, ownerPath, { problem: new Stop('verifyFailed', { app: 'core' }),
      accepts: user => user?.id === 'owner' && user.email?.trim() })
    const coreCookie = this.guest ? undefined : await this.signInCore(urls, owner, new Stop('verifyFailed', { app: 'core' }))
    for (const { id } of services) await this.checkApp(target, id, urls, owner, apps,
      { coreCookie, setup, ...(!setup && { attempts: this.attempts }) })
    // Ends the sessions of the installer in every app. They would also expire by themselves.
    for (const cookie of [coreCookie, this.coreCookie]) if (cookie)
      await this.request(urls.core, '/auth/logout', { method: 'POST', body: {}, cookie }).catch(() => {})
    this.coreCookie = undefined
  }
}

module.exports = { Owners, basicAuth }
