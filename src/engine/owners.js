const { Stop } = require('./stop')

// Creates the first sign-in of every app right after it starts, before anyone else can.
class Owners {
  constructor({ fetch = globalThis.fetch, store, sleep, signal, attempts = 120 }) {
    Object.assign(this, { fetch, store, sleep, signal, attempts })
  }

  async request(url, path, { body, cookie, authorization } = {}) {
    const response = await this.fetch(url + path, {
      method: body ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: url, ...(cookie && { Cookie: cookie }),
        ...(authorization && { Authorization: authorization }) },
      body: body && JSON.stringify(body),
    })
    const cookies = (response.headers.getSetCookie?.() ?? []).map(line => line.split(';')[0]).join('; ')
    const data = await response.json().catch(() => null)
    return { status: response.status, data, cookies }
  }

  async waitFor(url, app, options) {
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      if (this.signal?.aborted) throw new Stop('cancelled')
      try {
        const { status } = await this.request(url, '/', options)
        if (status === 402) throw new Stop('licenseRefused')
        if (status < 500) return
      } catch (error) { if (error instanceof Stop) throw error }
      await this.sleep(5000)
    }
    throw new Stop('appNotReady', { app })
  }

  setups({ email, password, code, secret }) {
    return {
      core: ['/auth/setup', { username: email, email, password, invite_code: code, setup_token: secret('coreToken') }],
      bots: ['/api/setup', { username: email, email, password, invite_code: code }],
      pulse: ['/api/auth/setup', { email, password, invite_code: code }],
      vibe: ['/api/auth/signup', { email, password, token: secret('vibeOwner'), invite_code: code }],
    }
  }

  // The invite is created and used by the installer. The user never sees it.
  async invite(admin, { email, password }) {
    if (this.code) return this.code
    const login = await this.request(admin, '/api/auth/login', { body: { username: email, password } })
    const { status, data } = await this.request(admin, '/api/admin/invites',
      { body: { max_uses: 4, expires_in_days: 1, note: 'Blasto stack installer' }, cookie: login.cookies })
    this.code = data?.data?.invite?.code
    if (status >= 300 || !this.code) throw new Stop('ownerFailed', { app: 'admin' })
    return this.code
  }

  async claim(id, urls, { email, password }) {
    const claimed = this.store.state.claimed ?? {}
    await this.waitFor(urls[id], id)
    // Command Center has no first sign-in to create.
    if (claimed[id] || id === 'command-center') return
    let path, body
    if (id === 'admin') [path, body] = ['/api/auth/setup', { username: email, password }]
    else [path, body] = this.setups({ email, password, code: await this.invite(urls.admin, { email, password }),
      secret: name => this.store.secret(name) })[id]
    const { status } = await this.request(urls[id], path, { body })
    if (status === 402) throw new Stop('licenseRefused')
    if (status >= 300) {
      // An earlier run may have stopped between the setup and saving it. The password then still works.
      const login = { admin: '/api/auth/login', core: '/auth/login' }[id]
      if (!login || (await this.request(urls[id], login, { body: { username: email, password } })).status >= 300)
        throw new Stop('ownerFailed', { app: id })
    }
    this.store.update({ claimed: { ...claimed, [id]: true } })
  }
}

module.exports = { Owners }
