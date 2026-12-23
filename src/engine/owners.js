const { Stop } = require('./stop')
const { services, heartbeatTokens } = require('./services')

const basicAuth = ({ email, password }) => 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64')

const signInPaths = {
  admin: '/api/auth/login', core: '/auth/login', bots: '/api/login', pulse: '/api/auth/login', vibe: '/api/auth/login',
  'command-center': '/api/auth/login',
}

// What each app reports about itself. Every list has only the steps that the installer completes. Email, compute workers,
// AI providers and phones are added by the customer later, so those steps may still be open.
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

// Creates the first sign-in of every app right after it starts, before anyone else can.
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
    return { status: response.status, data, cookies }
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

  setups({ email, password, code, secret }) {
    return {
      core: ['/auth/setup', { username: email, email, password, invite_code: code, setup_token: secret('coreToken') }],
      bots: ['/api/setup', { username: email, email, password, invite_code: code }],
      pulse: ['/api/auth/setup', { email, password, invite_code: code }],
      vibe: ['/api/auth/signup', { email, password, token: secret('vibeOwner'), invite_code: code }],
      'command-center': ['/api/auth/setup', { username: email, email, password, invite_code: code }],
    }
  }

  // The invite is created and used by the installer. The user never sees it.
  async invite(admin, { email, password }) {
    if (this.code) return this.code
    const login = await this.request(admin, '/api/auth/login', { body: { username: email, password } })
    const { status, data } = await this.request(admin, '/api/admin/invites',
      { body: { max_uses: 5, expires_in_days: 1, note: 'Blasto stack installer' }, cookie: login.cookies })
    this.code = data?.data?.invite?.code
    if (status >= 300 || !this.code) throw new Stop('ownerFailed', { app: 'admin' })
    return this.code
  }

  async claim(id, urls, { email, password }) {
    const claimed = this.store.state.claimed ?? {}
    await this.waitFor(urls[id], id)
    if (claimed[id]) return
    // Until the route to its sign-in service works everywhere, Command Center itself answers and refuses.
    if (id === 'command-center')
      await this.until(new Stop('appNotReady', { app: id }), urls[id], '/api/auth/me', { attempts: this.attempts })
    let path, body
    if (id === 'admin') [path, body] = ['/api/auth/setup', { username: email, password }]
    else [path, body] = this.setups({ email, password, code: await this.invite(urls.admin, { email, password }),
      secret: name => this.store.secret(name) })[id]
    const { status } = await this.request(urls[id], path, { body })
    if (status === 402) throw new Stop('licenseRefused')
    if (status >= 300) {
      // An earlier run may have stopped between the setup and saving it. The password then still works.
      if ((await this.signIn(id, urls, { email, password })).status >= 300) throw new Stop('ownerFailed', { app: id })
    }
    this.store.update({ claimed: { ...claimed, [id]: true } })
  }

  /** Saves the addresses of Core and Vibe and a Core token in the settings of Bots and Pulse. Done once, so later changes stay. */
  async link(urls, owner) {
    const { state, secrets } = this.store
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

  /** Opens Command Center as its owner once. This proves the sign-in and makes the app create its tables. */
  async openCommandCenter(urls, owner) {
    if (this.store.state.commandCenterOpened) return
    const app = 'command-center'
    const { status, cookies } = await this.signIn(app, urls, owner)
    if (status >= 300 || !cookies) throw new Stop('ownerFailed', { app })
    await this.until(new Stop('appNotReady', { app }), urls[app], '/api/home', { cookie: cookies })
    this.store.update({ commandCenterOpened: true })
  }

  /** The last step. Asks every app whether it is healthy, accepts the sign-in and has finished its setup. */
  async verify(target, urls, owner) {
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
      if (target === 'on-premise' && app === 'command-center') {
        // Its identity service runs only on Cloudflare.
        await healthy()
        continue
      }
      // Only an app that is still starting gets another try. Repeating a refused password would lock the account for a while.
      const { status, cookies: cookie } = await this.until(problem, urls[app], signInPaths[app],
        { body: { username: owner.email, ...owner }, ready: status => status < 500 })
      if (status >= 300 || !cookie) throw problem
      await healthy({ cookie })
      await this.until(problem, urls[app], page, { cookie, ready: (status, data) => status < 300 && finished(data) })
    }
  }
}

module.exports = { Owners, basicAuth }
