const { Stop } = require('./stop')
const { services, heartbeatTokens, ssoPath, ssoSecret, ssoClient, nativeClients } = require('./services')

const clientsPath = '/api/admin/sso/clients'
const ownerPath = '/api/users/owner'
// Both targets install all six apps, including those without browser sign-in.
const ownerRoles = { core: 'owner', vibe: 'admin', pulse: 'admin', bots: 'admin', command_center: 'owner', admin: 'admin' }

function displayName(account, email) {
  for (const name of [account.display_name, account.name, email.split('@')[0]]) {
    if (typeof name === 'string' && name.trim() && name.trim().length <= 100 && !/\p{Cc}/u.test(name)) return name.trim()
  }
  return 'Blasto'
}

const basicAuth = ({ email, password }) => 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64')

// Password sign-in, as older phone and desktop apps use it. Core checks the password for every app.
const signInPaths = { core: '/auth/login', bots: '/api/login', pulse: '/api/auth/login' }

// What each app reports about itself. Email, compute workers, AI providers and phones may still be open.
const steps = (...ids) => data => ids.every(id => data?.steps?.some(step => step.id === id && step.status === 'complete'))
const walkthrough = '/api/setup/walkthrough'
const checks = {
  admin: { health: '/api/health', page: '/api/auth/session', finished: data => data?.authenticated === true },
  core: { health: '/api/health', page: walkthrough, finished: steps('owner', 'storage') },
  bots: { health: '/api/health', page: walkthrough, finished: steps('owner', 'storage', 'services') },
  pulse: { health: '/api/health', page: walkthrough,
    finished: data => ['owner', 'core', 'vibe'].every(id => data?.checklist?.[id] === true) },
  vibe: { health: '/api/capabilities', page: walkthrough, finished: steps('owner', 'storage', 'worker', 'services') },
  'command-center': { health: '/api/health', page: '/api/home', finished: data => Boolean(data) },
}

// Creates the owner in Core right after it starts, before anyone else can, and signs that owner in to the other apps.
class Owners {
  constructor({ fetch = globalThis.fetch, store, sleep, signal, attempts = 120 }) {
    Object.assign(this, { fetch, store, sleep, signal, attempts })
  }

  async request(url, path, { body, method = body ? 'POST' : 'GET', cookie, authorization } = {}) {
    const response = await this.fetch(url + path, {
      method, redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: url, ...(cookie && { Cookie: cookie }),
        ...(authorization && { Authorization: authorization }) },
      body: body && JSON.stringify(body),
    })
    const cookies = (response.headers.getSetCookie?.() ?? []).map(line => line.split(';')[0]).join('; ')
    const data = await response.json().catch(() => null)
    return { status: response.status, data, cookies, location: response.headers.get('location') }
  }

  /** Repeats a request until `ready` accepts its status and data. Ends with `problem` after the given attempts. */
  async until(problem, url, path, { ready = status => status < 300, attempts = 12, ...options } = {}) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await this.sleep(5000)
      if (this.signal?.aborted) throw new Stop('cancelled')
      try {
        const response = await this.request(url, path, options)
        if (response.status === 402) throw new Stop('licenseRefused')
        if (ready(response.status, response.data)) return response
      } catch (error) { if (error instanceof Stop) throw error }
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

  /** Creates the owner in Core. Admin cannot issue an invite yet, so Core accepts a generated code together with its token. */
  async claim(url, { email, password }) {
    const { store } = this, { claimed } = store.state
    await this.waitFor(url, 'core')
    if (claimed?.core) return
    const { status } = await this.request(url, '/auth/setup', { body: { username: email, email, password,
      invite_code: store.secret('coreInvite'), setup_token: store.secret('coreToken') } })
    if (status === 402) throw new Stop('licenseRefused')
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
    const body = {}
    if (!user.email?.trim()) body.email = email
    if (!user.display_name?.trim()) body.display_name = displayName(account, body.email ?? user.email)
    // Core replaces the whole apps map on PATCH. Keep custom apps, permissions and scopes.
    const apps = { ...user.apps }
    for (const [app, role] of Object.entries(ownerRoles)) {
      if (apps[app]?.role) continue
      apps[app] = { ...apps[app], role }
      body.apps = apps
    }
    const command = apps.command_center
    if (tenant && command.scopes?.tenant_id !== tenant) {
      apps.command_center = { ...command, scopes: { ...command.scopes, tenant_id: tenant } }
      body.apps = apps
    }
    if (Object.keys(body).length) await this.askCore(urls, ownerPath, { problem, method: 'PATCH', body })
  }

  /**
   * Registers the apps in Core, and their desktop and mobile apps as public clients without a secret. Newer versions of
   * Core list those already. Every run sends the same clients and secrets and keeps names and addresses of the customer.
   */
  async register(urls, apps) {
    const call = (path, options) => this.askCore(urls, path, options)
    const { clients: saved = [] } = await call(clientsPath)
    const web = apps.map(id => ssoClient(id, urls))
    for (const client of [...web, ...nativeClients]) {
      const known = saved.find(({ client_id }) => client_id === client.client_id)
      const merged = list => [...new Set([...client[list], ...known?.[list] ?? []])]
      await call(clientsPath, { body: { ...client, name: known?.name ?? client.name,
        ...(!client.public && { client_secret: ssoSecret(client.client_id, name => this.store.secret(name)) }),
        ...(known?.backchannel_logout_uri && { backchannel_logout_uri: known.backchannel_logout_uri }),
        redirect_uris: merged('redirect_uris'), post_logout_redirect_uris: merged('post_logout_redirect_uris') } })
    }
  }

  /** Opens an app like a browser that is signed in to Core only. Returns the session of the app. */
  async enter(id, urls, coreCookie) {
    const url = urls[id], problem = new Stop('ssoFailed', { app: id })
    const { client_id, redirect_uris: [callback] } = ssoClient(id, urls)
    const answered = { ready: status => status < 500 }
    await this.until(problem, url, '/api/auth/session', { ready: (status, data) =>
      status < 300 && data?.sso_enabled === true && data.sso_login_url === ssoPath + 'login' })
    const login = await this.until(problem, url, ssoPath + 'login', answered)
    const target = URL.parse(login.location ?? '')
    if (login.status !== 302 || !target || target.origin + target.pathname !== urls.core + '/authorize' ||
      target.searchParams.get('client_id') !== client_id || target.searchParams.get('redirect_uri') !== callback) throw problem
    const { location } = await this.until(problem, urls.core, target.pathname + target.search, { ...answered, cookie: coreCookie })
    if (!location?.startsWith(callback + '?') || !new URL(location).searchParams.get('code')) throw problem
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
    for (const service of ['worker', 'core', 'bots'])
      await this.until(new Stop('heartbeatFailed'), url, '/api/setup/heartbeat',
        { body: { service }, authorization: 'Bearer ' + tokens[`VIBE_${service.toUpperCase()}_TOKEN`] })
  }

  /**
   * The last step. Checks that Core knows the desktop and mobile apps as public clients. Signs in to Core once and opens
   * every app with that session. Then asks each app whether it is healthy and has finished its setup. `apps` are the ones
   * that sign in through Core.
   */
  async verify(target, urls, owner, apps) {
    await this.until(new Stop('ssoFailed', { app: 'core' }), urls.core, '/.well-known/openid-configuration', { ready: (status, data) =>
      status < 300 && data?.issuer === urls.core && data.authorization_endpoint === urls.core + '/authorize' })
    await this.askCore(urls, clientsPath, { accepts: data => nativeClients.every(native =>
      data?.clients?.some(client => client.client_id === native.client_id && client.public === true)) })
    await this.askCore(urls, ownerPath, { problem: new Stop('verifyFailed', { app: 'core' }),
      accepts: user => user?.id === 'owner' && user.email?.trim() })
    const coreCookie = await this.signInCore(urls, owner, new Stop('verifyFailed', { app: 'core' }))
    for (const { id: app } of services) {
      const { health, page, finished } = checks[app]
      const problem = new Stop('verifyFailed', { app })
      const healthy = options => this.until(problem, urls[app], health,
        { ...options, ready: (status, data) => status < 300 && data?.safe_mode !== true })
      if (target === 'on-premise' && app === 'vibe') {
        // Its container has no accounts and no checklist. The gateway must ask for the password and accept it.
        await healthy({ authorization: basicAuth(owner) })
        await this.until(problem, urls[app], health, { ready: status => status === 401 })
        continue
      }
      if (app !== 'core' && !apps.includes(app)) {
        await healthy()
        continue
      }
      const cookie = app === 'core' ? coreCookie : await this.enter(app, urls, coreCookie)
      await healthy({ cookie })
      await this.until(problem, urls[app], page, { cookie, ready: (status, data) => status < 300 && finished(data) })
    }
    // Ends the sessions of the installer in every app. They would also expire by themselves.
    for (const cookie of [coreCookie, this.coreCookie]) if (cookie)
      await this.request(urls.core, '/auth/logout', { method: 'POST', body: {}, cookie }).catch(() => {})
    this.coreCookie = undefined
  }
}

module.exports = { Owners, basicAuth }
