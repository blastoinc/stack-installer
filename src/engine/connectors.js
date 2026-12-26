const { ask, write, strings } = require('../blasto-runtime')
const { Stop } = require('./stop')

const accountsPath = '/api/connectors/accounts'

/** Whether this Cloudflare install should also save Cloudflare in Core. An empty choice means yes. */
function wantsConnectCore(target, chosen) {
  const value = chosen === false ? 'false' : chosen === true ? 'true' : chosen
  return ask('ask.connectCore', strings({ target, chosen: value }))
}

/**
 * Prepares the key that Core seals connections with, before the settings are made. Returns "customer" when Core already has
 * a key that this installer did not create, so that it is not sent.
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
 * Saves the Cloudflare sign-in of this install in Core, so Connections shows it as connected.
 * A failure is recorded and never stops the stack. A later repair does not replace or restore a connection the customer changed.
 */
async function connectCloudflareToCore({ owners, cloudflare, store, urls, accountId, wanted, sleep, signal }) {
  if (!wanted) return finish(store, 'skipped', [])
  const token = store.secret('coreToken')
  const listed = await coreCall(owners, urls, accountsPath, { token, sleep, signal })
  if (!listed) return finish(store, 'failed', [])
  const existing = ask('judge.cloudflare', { items: providersOf(listed) })
  const plan = write('text.connectPlan', strings({ wanted: true, linked: store.state.cloudflareCoreLinked === true, existing }))
  if (plan !== 'connect') {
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
  let access
  try { access = await cloudflare.token() } catch { return finish(store, 'failed', scopes) }
  const body = ask('make.connector', { accountId: accountId ?? '', access, scopes })
  const saved = await coreCall(owners, urls, accountsPath, { token, sleep, signal, body })
  const present = saved?.account?.provider === 'cloudflare'
  if (present) store.update({ cloudflareCoreLinked: true, cloudflareCoreScopes: scopes })
  return finish(store, write('text.connectStatus', { plan: 'connect', saved: present, present, scopes }), scopes)
}

function finish(store, status, scopes) {
  const cloudflareCore = { status, scopes }
  store.update({ cloudflareCore })
  return cloudflareCore
}

async function coreCall(owners, urls, path, { token, sleep, signal, body } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1000)
    if (signal?.aborted) throw new Stop('cancelled')
    try {
      const { status, data } = await owners.request(urls.core, path, {
        body, authorization: 'Bearer ' + token,
      })
      if (status < 300 && data) return data
    } catch (error) {
      if (error instanceof Stop && error.code === 'cancelled') throw error
    }
  }
  return null
}

module.exports = { wantsConnectCore, prepareConnectorKey, connectCloudflareToCore, accountsPath }
