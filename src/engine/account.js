const fs = require('node:fs')
const { Stop } = require('./stop')

const accountUrl = env => new URL(env.BLASTO_ACCOUNT_URL || 'https://admin.blasto.dev').origin
const text = value => typeof value === 'string' && value.trim() !== ''
const https = value => { try { return new URL(value).protocol === 'https:' } catch { return false } }

/** Checks everything the install depends on before anything is created. */
function validateGrant(grant, { local = false } = {}) {
  const ok = grant && text(grant.account?.email) && text(grant.license?.key) && text(grant.license?.public_key) &&
    https(grant.license?.server) && text(grant.release?.version)
  if (!ok) throw new Stop('accountResponse')
  for (const item of Object.values(grant.release.packages ?? {})) {
    const source = https(item?.url) || (local && text(item?.file))
    if (!source || !/^[0-9a-f]{64}$/.test(item.sha256)) throw new Stop('accountResponse')
  }
  for (const image of Object.values(grant.release.images ?? {}))
    if (!/^[\w.\-/:@]+$/.test(image)) throw new Stop('accountResponse')
  return grant
}

// Browser sign-in with the OAuth device flow. The contract is in docs/ACCOUNT_API.md.
class Account {
  constructor({ env = process.env, fetch = globalThis.fetch, sleep, signal } = {}) {
    this.env = env
    this.fetch = fetch
    this.sleep = sleep
    this.signal = signal
    this.base = accountUrl(env)
  }

  async request(path, { body, token } = {}) {
    let response
    try {
      response = await this.fetch(this.base + '/api/v1/installer/' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }),
          ...(token && { Authorization: 'Bearer ' + token }) },
        body: body && JSON.stringify(body),
      })
    } catch { throw new Stop('accountOffline') }
    const result = await response.json().catch(() => null)
    return { status: response.status, data: result?.data, error: result?.error }
  }

  /** Opens the browser through `ui.browser` and resolves once the user has approved this installer. */
  async signIn(ui, language = 'en') {
    const file = this.env.BLASTO_STACK_GRANT
    if (file) {
      this.grant = validateGrant(JSON.parse(fs.readFileSync(file, 'utf8')), { local: true })
      return this.grant.account
    }
    const start = await this.request('device', { body: { client: 'stack-installer', language } })
    if (start.status === 404) throw new Stop('accountUnavailable')
    const { device_code, user_code, verification_uri_complete: url, expires_in, interval = 5 } = start.data ?? {}
    if (start.status !== 200 || !text(device_code) || !https(url)) throw new Stop('accountResponse')
    const { hostname } = new URL(url)
    if (hostname !== new URL(this.base).hostname && !/(^|\.)blasto\.dev$/.test(hostname)) throw new Stop('accountResponse')
    ui.browser({ service: 'blasto', url, code: user_code })

    let wait = interval
    const end = Date.now() + expires_in * 1000
    while (Date.now() < end) {
      await this.sleep(wait * 1000)
      if (this.signal?.aborted) throw new Stop('cancelled')
      const { status, data, error } = await this.request('device/token', { body: { device_code } })
      if (status === 200 && text(data?.access_token)) {
        this.token = data.access_token
        return data.account
      }
      if (error === 'slow_down') wait += 5
      else if (error === 'access_denied') throw new Stop('accountDenied')
      else if (error === 'expired_token') break
      else if (error !== 'authorization_pending') throw new Stop('accountResponse')
    }
    throw new Stop('accountExpired')
  }

  /** Retrieves the license and the release for one target. Nothing here is ever typed by the user. */
  async entitlements(target) {
    if (this.grant) return this.grant
    if (!this.token) throw new Stop('signInFirst')
    const { status, data, error } = await this.request('grant?target=' + target, { token: this.token })
    if (status === 401) throw new Stop('signInFirst')
    if (error === 'access_pending') throw new Stop('accessPending')
    if (error === 'no_license') throw new Stop('noLicense')
    if (error === 'plan_incomplete') throw new Stop('planIncomplete')
    if (error === 'INSTALLER_RELEASE_UNAVAILABLE') throw new Stop('releaseUnavailable')
    if (status !== 200) throw new Stop('accountResponse')
    return validateGrant(data)
  }
}

module.exports = { Account, validateGrant }
