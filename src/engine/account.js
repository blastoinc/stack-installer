const fs = require('node:fs')
const { ask, write, strings, constants } = require('../blasto-runtime')
const { Stop } = require('./stop')

// The rules for every answer are in blasto/account.blasto.
const accountUrl = env => new URL(env.BLASTO_ACCOUNT_URL || constants().accountServer).origin
const text = value => typeof value === 'string' ? value : ''
const https = value => { try { return new URL(value).protocol === 'https:' } catch { return false } }
const listed = value => (Array.isArray(value) ? value : []).map(String).filter(Boolean)

/** Products named on the grant, from the license, the entitlements or the grant itself. */
function grantProducts(grant) {
  return listed(grant?.license?.products ?? grant?.entitlements?.products ?? grant?.products)
}

function grantPlan(grant) {
  return text(grant?.license?.plan ?? grant?.plan ?? grant?.entitlements?.plan).trim()
}

/** Checks everything the install depends on before anything is created. */
function validateGrant(grant, { local = false } = {}) {
  const { account, license, release } = grant ?? {}
  const { tenant_id, ...fields } = license ?? {}
  const plan = grantPlan(grant)
  const tenant = ask('judge.grant', {
    tenant: text(tenant_id),
    texts: [account?.email, license?.key, license?.public_key, release?.version].map(text), https: https(license?.server), local,
    packages: Object.values(release?.packages ?? {}).map(item =>
      ({ https: https(item?.url), file: text(item?.file).trim() !== '', sha256: text(item?.sha256) })),
    images: Object.values(release?.images ?? {}).map(String),
    plan, products: grantProducts(grant),
  })
  return { ...grant, license: { ...fields, ...tenant } }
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
    if (start.status !== 200 || !text(device_code).trim() || !https(url)) throw new Stop('accountResponse')
    const { hostname } = new URL(url)
    if (!ask('ask.signInHost', { host: hostname, server: new URL(this.base).hostname })) throw new Stop('accountResponse')
    ui.browser({ service: 'blasto', url, code: user_code })

    let wait = interval
    const end = Date.now() + expires_in * 1000
    while (Date.now() < end) {
      await this.sleep(wait * 1000)
      if (this.signal?.aborted) throw new Stop('cancelled')
      const { status, data, error } = await this.request('device/token', { body: { device_code } })
      const next = write('ask.signIn', strings({ status, token: text(data?.access_token).trim() !== '', error }))
      if (next === 'done') {
        this.token = data.access_token
        return data.account
      }
      if (next === 'expired') break
      if (next === 'slower') wait += 5
      else if (next !== 'wait') throw new Stop(next)
    }
    throw new Stop('accountExpired')
  }

  /** Retrieves the license and the release for one target. Nothing here is ever typed by the user. */
  async entitlements(target) {
    const file = this.env.BLASTO_STACK_GRANT
    if (this.grant && (file || this.grantTarget === target)) return this.grant
    if (file) {
      this.grant = validateGrant(JSON.parse(fs.readFileSync(file, 'utf8')), { local: true })
      return this.grant
    }
    if (!this.token) throw new Stop('signInFirst')
    const { status, data, error } = await this.request('grant?target=' + target, { token: this.token })
    const problem = write('ask.grant', strings({ status, error }))
    if (problem) throw new Stop(problem)
    this.grant = validateGrant(data)
    this.grantTarget = target
    return this.grant
  }
}

module.exports = { Account, validateGrant }
