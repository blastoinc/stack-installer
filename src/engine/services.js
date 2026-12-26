const { ask, strings, constants } = require('../blasto-runtime')
const { storageRequest } = require('./storage')
const { mailRequest } = require('./email')

// The apps, their addresses and their settings are defined in blasto/catalog.blasto and blasto/settings.blasto.
/** The sign-in that an earlier version put in front of Command Center. */
const retired = 'command-center-identity'
const { apps: services, companions, d1Tables, databaseNames: databases, mysqlCa, dockerHost, ssoPath, nativeClients } = constants()

const workerName = id => 'blasto-' + id
const hostnames = (domain, prefix = '') => ask('ask.hostnames', { domain, prefix })
const publicUrls = hosts => ask('ask.urls', strings(hosts))
const ssoApps = (target, urls) => ask('ask.ssoApps', { target, core: urls.core })

/** Resolves the named secrets. Missing ones are created now and kept. */
const resolved = (names, secret) => Object.fromEntries(names.map(name => [name, String(secret(name))]))
const heartbeatTokens = secret => ask('ask.heartbeats', resolved(['vibeWorkerToken', 'coreToken', 'vibeBotsToken'], secret))

/** Everything that the settings of the apps depend on, in the shape of SettingsIn. */
function settingsRequest({ target, grant, database, urls, secret, local, storage, email, accountId, aiKeys, d1, mysql }) {
  const { key, public_key, tenant_id, server } = grant.license
  const names = ask('ask.secrets', strings({ target, core: urls.core, storage: storage?.storage, server: mysql?.address }))
  return {
    target, database: database ?? '', local: local === true, accountId: accountId ?? '',
    license: strings({ key, public_key, tenant_id, server: new URL(server).origin }),
    urls: strings(urls), secrets: resolved(names, secret), aiKeys: strings(aiKeys), ...storageRequest(storage), mail: mailRequest(email),
    mysql: { ...strings(mysql, ['host', 'port', 'database', 'user', 'password', 'encryption', 'address']), ca: Boolean(mysql?.ca) },
    d1: strings(d1),
  }
}

/** Worker variables and secrets per app and companion. `database` is "hyperdrive" or "d1". */
const workerSettings = options => ask('make.workerSettings', settingsRequest({ target: 'cloudflare', ...options }))

/** Container settings per app. `mysql` is the customer's own server. */
const nodeSettings = options => ask('make.nodeSettings', settingsRequest({ ...options, target: 'on-premise' }))

module.exports = {
  retired, services, companions, workerName, hostnames, publicUrls, settingsRequest, workerSettings, nodeSettings, heartbeatTokens,
  d1Tables, databases, mysqlCa, dockerHost, ssoApps, ssoPath, nativeClients,
}
