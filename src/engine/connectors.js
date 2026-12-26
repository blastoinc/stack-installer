const { ask, write, strings } = require('../blasto-runtime')
const { Stop } = require('./stop')

const accountsPath = '/api/connectors/accounts'

/** Whether this Cloudflare install should also save Cloudflare in Core. An empty choice means yes. */
function wantsConnectCore(target, chosen) {
  const value = chosen === false ? 'false' : chosen === true ? 'true' : chosen
  return ask('ask.connectCore', strings({ target, chosen: value }))
}

/**
 * Prepares the key that Core seals connections with, before the settings are made. Returns "worker" when the Core Worker
 * already has one, so that it is not sent.
 */
function prepareConnectorKey(store, secretNames = []) {
  const { connectorKey, coreKey } = store.secrets
  const source = write('text.connectorKey', strings({ kept: Boolean(connectorKey),
    onWorker: secretNames.includes('BLASTO_CONNECTOR_KEY'), coreKey: Boolean(coreKey) }))
  if (source === 'core') store.keep('connectorKey', coreKey)
  return source
}

const providersOf = data => (Array.isArray(data?.accounts) ? data.accounts : [])
  .map(account => account?.provider).filter(name => typeof name === 'string')

/**
 * Saves a lasting Cloudflare credential in Core, so Connections shows it as connected.
 * A Wrangler browser sign-in is replaced with a token that does not expire with it.
 * A failure is recorded and never stops the stack. A later repair does not replace or restore a connection the customer changed.
 * A repair does replace a short-lived sign-in that this installer saved earlier, and only when Core still has that same connection ID.
 */
async function connectCloudflareToCore({ owners, cloudflare, store, urls, accountId, wanted, sleep, signal, ui }) {
  if (!wanted) return finish(store, 'skipped', [])
  const token = store.secret('coreToken')
  const listed = await coreCall(owners, urls, accountsPath, { token, sleep, signal })
  if (!listed) return finish(store, 'failed', [])
  const existing = ask('judge.cloudflare', { items: providersOf(listed) })
  // Core named the connection when this installer saved it. Any other one belongs to the customer.
  const own = typeof store.state.cloudflareCoreId === 'string' ? store.state.cloudflareCoreId : ''
  const ids = (Array.isArray(listed.accounts) ? listed.accounts : [])
    .filter(account => account?.provider === 'cloudflare' && typeof account.id === 'string')
    .map(account => account.id)
  const ours = ask('judge.savedConnection', { name: own, items: ids })
  const plan = write('text.connectPlan', strings({ wanted: true, linked: store.state.cloudflareCoreLinked === true,
    existing, lasting: store.state.cloudflareCoreLasting === true, ours }))
  if (plan !== 'connect' && plan !== 'renew') {
    if (existing) store.update({ cloudflareCoreLinked: true })
    const scopes = store.state.cloudflareCoreScopes ?? []
    return finish(store, write('text.connectStatus', { plan, saved: false, present: existing, scopes }), scopes)
  }
  const names = ask('ask.scopes', {})
  const ok = []
  for (const name of names) {
    const route = ask('ask.scopeRoute', strings({ name, accountId }))
    if (route && await cloudflare.allows(route)) ok.push(name)
  }
  const scopes = ask('make.activeScopes', { items: ok })
  const access = await cloudflare.lastingAccess(ui, accountId, scopes)
  if (!access) return finish(store, 'failed', scopes)
  const body = ask('make.connector', { accountId: accountId ?? '', access, scopes })
  const saved = plan === 'renew'
    ? await coreCall(owners, urls, accountsPath + '/' + encodeURIComponent(own), { token, sleep, signal, body, method: 'PATCH' })
    : await coreCall(owners, urls, accountsPath, { token, sleep, signal, body })
  const present = saved?.account?.provider === 'cloudflare'
  if (present) store.update({ cloudflareCoreLinked: true, cloudflareCoreScopes: scopes, cloudflareCoreLasting: true,
    cloudflareCoreId: saved.account.id })
  return finish(store, write('text.connectStatus', { plan, saved: present, present, scopes }), scopes)
}

function finish(store, status, scopes) {
  const cloudflareCore = { status, scopes }
  store.update({ cloudflareCore })
  return cloudflareCore
}

async function coreCall(owners, urls, path, { token, sleep, signal, body, method } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1000)
    if (signal?.aborted) throw new Stop('cancelled')
    try {
      const { status, data } = await owners.request(urls.core, path, {
        body, method, authorization: 'Bearer ' + token,
      })
      if (status < 300 && data) return data
    } catch (error) {
      if (error instanceof Stop && error.code === 'cancelled') throw error
    }
  }
  return null
}

module.exports = { wantsConnectCore, prepareConnectorKey, connectCloudflareToCore, accountsPath }
